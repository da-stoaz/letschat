using System.Text.Json;
using CoreApi.Data;
using Microsoft.AspNetCore.Identity;
using Microsoft.EntityFrameworkCore;

namespace CoreApi.Services;

/// <summary>
/// Removes unconfirmed uploads and confirmed objects no longer referenced by
/// the chat domain. Database rows remain until MinIO deletion succeeds, so a
/// dependency outage can delay cleanup but can never make an object unknown.
/// </summary>
public sealed class PendingUploadSweeper(
    IServiceScopeFactory scopes,
    StorageService storage,
    SpacetimeClient spacetime,
    StorageInventoryState inventory,
    ILogger<PendingUploadSweeper> logger) : BackgroundService
{
    private static readonly TimeSpan Interval = TimeSpan.FromMinutes(1);
    private const long GraceSeconds = 60;
    private const long ConfirmedGraceSeconds = 3600;
    private const int BatchSize = 500;
    private bool _inventoryImported;
    private bool _initFenceSettled;
    private bool _spacesBackfilled;
    // Keyset cursor over ConfirmedUploads. Referenced objects keep their rows
    // forever, so always taking the oldest batch would re-check the same live
    // objects and never reach newer orphans once more than BatchSize exist.
    private long _cursorConfirmedAt;
    private string? _cursorStorageKey;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(Interval);
        do
        {
            try
            {
                await SweepOnceAsync(stoppingToken);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "Could not sweep expired pending uploads; will retry.");
            }
        }
        while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    internal async Task SweepOnceAsync(CancellationToken ct)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<AppDbContext>();
        var cutoff = DateTimeOffset.UtcNow.ToUnixTimeSeconds() - GraceSeconds;
        var expired = await db.PendingUploads
            .AsNoTracking()
            .Where(p => p.ExpiresAt < cutoff)
            .OrderBy(p => p.ExpiresAt)
            .Take(BatchSize)
            .ToListAsync(ct);

        var swept = 0;
        foreach (var pending in expired)
        {
            try
            {
                // Hold the same row lock as /uploads/confirm and /uploads/abort.
                // An old sweep candidate must never abort a session completing
                // concurrently or delete its just-confirmed object.
                await using var tx = db.Database.IsRelational()
                    ? await db.Database.BeginTransactionAsync(ct) : null;
                var current = db.Database.IsRelational()
                    ? await db.PendingUploads.FromSqlInterpolated($"""
                        SELECT * FROM "PendingUploads" WHERE "Id" = {pending.Id} FOR UPDATE
                        """).SingleOrDefaultAsync(ct)
                    : await db.PendingUploads.FindAsync([pending.Id], ct);
                if (current is null || current.ExpiresAt >= cutoff) continue;
                if (current.MultipartUploadId is { } multipartId)
                    await storage.AbortMultipartAsync(current.StorageKey, multipartId, ct);
                await storage.DeleteObjectAsync(current.StorageKey);
                db.PendingUploads.Remove(current);
                swept += await db.SaveChangesAsync(ct);
                if (tx is not null) await tx.CommitAsync(ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex,
                    "Could not remove expired pending upload {UploadId}; its quota remains reserved.",
                    pending.Id);
            }
        }

        if (swept > 0)
        {
            logger.LogInformation("Removed {Count} expired pending upload(s) from storage.", swept);
        }

        await SweepUnreferencedConfirmedAsync(db, ct);
    }

    private async Task SweepUnreferencedConfirmedAsync(AppDbContext db, CancellationToken ct)
    {
        if (!_inventoryImported)
        {
            await ImportExistingObjectsAsync(db, ct);
            _inventoryImported = true;
            inventory.MarkReady();
        }
        if (!_spacesBackfilled)
        {
            _spacesBackfilled = await BackfillSpacesAsync(db, ct);
        }
        if (!_initFenceSettled)
        {
            var oldest = await db.ConfirmedUploads.MinAsync(upload => (long?)upload.ConfirmedAt, ct);
            _initFenceSettled = await spacetime.ReleaseStorageInitFenceAsync(oldest, ct);
        }
        if (!await spacetime.EnsureStorageReferencesReadyAsync(ct))
        {
            return;
        }

        var cutoff = DateTimeOffset.UtcNow.ToUnixTimeSeconds() - ConfirmedGraceSeconds;
        var query = db.ConfirmedUploads
            .AsNoTracking()
            .Where(upload => upload.ConfirmedAt < cutoff);
        if (_cursorStorageKey is { } afterKey)
        {
            var afterAt = _cursorConfirmedAt;
            query = query.Where(upload => upload.ConfirmedAt > afterAt
                || (upload.ConfirmedAt == afterAt && string.Compare(upload.StorageKey, afterKey) > 0));
        }
        var candidates = await query
            .OrderBy(upload => upload.ConfirmedAt)
            .ThenBy(upload => upload.StorageKey)
            .Take(BatchSize)
            .ToListAsync(ct);
        if (candidates.Count == 0)
        {
            _cursorStorageKey = null;
            return;
        }

        var claimed = await spacetime.ClaimUnreferencedStorageAsync(
            candidates.Select(upload => upload.StorageKey).ToArray(), ct);
        if (claimed is null)
        {
            return;
        }
        // A short page means the end was reached: wrap around next sweep.
        _cursorConfirmedAt = candidates[^1].ConfirmedAt;
        _cursorStorageKey = candidates.Count < BatchSize ? null : candidates[^1].StorageKey;

        var swept = 0;
        foreach (var upload in candidates.Where(upload => claimed.Contains(upload.StorageKey)))
        {
            try
            {
                swept += await DeleteClaimedAsync(db, storage, upload.StorageKey, cutoff, ct);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex,
                    "Could not remove unreferenced confirmed object {StorageKey}; will retry.",
                    upload.StorageKey);
            }
        }

        if (swept > 0)
        {
            logger.LogInformation("Removed {Count} unreferenced confirmed object(s) from storage.", swept);
        }
    }

    /// <summary>
    /// Deletes a key <c>claim_unreferenced_storage</c> claimed: the object, its
    /// poster frame and playback copy, then its row. Only a row confirmed before
    /// <paramref name="confirmedBefore"/> goes, so the collector never takes an
    /// upload still within its grace period. Returns the rows deleted.
    /// </summary>
    internal static async Task<int> DeleteClaimedAsync(
        AppDbContext db, StorageService storage, string storageKey, long confirmedBefore, CancellationToken ct)
    {
        db.ChangeTracker.Clear();
        await using var deletion = db.Database.IsRelational()
            ? await db.Database.BeginTransactionAsync(ct) : null;
        var current = await VideoPlaybackWorker.LockUploadAsync(db, storageKey, ct);
        if (current is null || current.ConfirmedAt >= confirmedBefore) return 0;
        await storage.DeleteObjectAsync(storageKey);
        await storage.DeleteObjectAsync(storageKey + VideoThumbnailWorker.KeySuffix);
        await storage.DeleteVideoPlaybackAsync(storageKey, ct);
        int deleted;
        if (db.Database.IsRelational())
        {
            deleted = await db.ConfirmedUploads
                .Where(row => row.StorageKey == storageKey && row.ConfirmedAt < confirmedBefore)
                .ExecuteDeleteAsync(ct);
        }
        else
        {
            db.ConfirmedUploads.Remove(current);
            deleted = await db.SaveChangesAsync(ct);
        }
        if (deletion is not null) await deletion.CommitAsync(ct);
        return deleted;
    }

    /// <summary>
    /// Charges channel attachments stored before uploads recorded their space
    /// (and objects adopted from the bucket) to that space, so per-space usage
    /// includes them. Each uploader's own channel view maps channel to space;
    /// files from channels the uploader can no longer see stay uncharged.
    /// Returns false to retry on the next sweep when SpacetimeDB is unreachable.
    /// </summary>
    private async Task<bool> BackfillSpacesAsync(AppDbContext db, CancellationToken ct)
    {
        var rows = await db.ConfirmedUploads
            .Where(row => row.ServerId == null && row.StorageKey.StartsWith("uploads/ch/"))
            .ToListAsync(ct);
        if (rows.Count == 0) return true;

        await using var scope = scopes.CreateAsyncScope();
        var users = scope.ServiceProvider.GetRequiredService<UserManager<ApplicationUser>>();
        var charged = 0;
        foreach (var byUploader in rows.GroupBy(row => row.Username))
        {
            var account = await users.FindByNameAsync(byUploader.Key);
            if (account is null) continue;
            var channels = await spacetime.QueryAsUserAsync(
                account.Id, "SELECT id, server_id FROM my_channels", "space usage backfill", ct);
            if (channels is null) return false;
            var spaceOf = channels
                .Where(row => row is [{ ValueKind: JsonValueKind.Number }, { ValueKind: JsonValueKind.Number }])
                .ToDictionary(row => row[0].GetUInt64(), row => row[1].GetInt64());
            foreach (var row in byUploader)
            {
                if (StorageKey.TryParse(row.StorageKey) is { Scope: StorageScope.Channel } key
                    && spaceOf.TryGetValue(key.Id, out var serverId))
                {
                    row.ServerId = serverId;
                    charged++;
                }
            }
        }
        await db.SaveChangesAsync(ct);
        if (charged > 0)
        {
            logger.LogInformation("Charged {Count} existing channel file(s) to their space.", charged);
        }
        return true;
    }

    private async Task ImportExistingObjectsAsync(AppDbContext db, CancellationToken ct)
    {
        string? continuationToken = null;
        var imported = 0;
        do
        {
            var page = await storage.ListObjectsPageAsync(continuationToken, ct);
            continuationToken = page.NextContinuationToken;
            var keys = page.Objects.Select(item => item.StorageKey).ToArray();
            var known = await db.ConfirmedUploads
                .Where(row => keys.Contains(row.StorageKey))
                .Select(row => row.StorageKey)
                .ToHashSetAsync(StringComparer.Ordinal, ct);
            var pending = await db.PendingUploads
                .Where(row => keys.Contains(row.StorageKey))
                .Select(row => row.StorageKey)
                .ToHashSetAsync(StringComparer.Ordinal, ct);

            foreach (var item in page.Objects)
            {
                var parsed = StorageKey.TryParse(item.StorageKey);
                // Derived posters live and die with their video, never as uploads.
                if (item.StorageKey.EndsWith(VideoThumbnailWorker.KeySuffix, StringComparison.Ordinal))
                {
                    continue;
                }
                if (parsed is null || item.Size <= 0
                    || known.Contains(item.StorageKey) || pending.Contains(item.StorageKey))
                {
                    continue;
                }
                db.ConfirmedUploads.Add(new ConfirmedUpload
                {
                    StorageKey = item.StorageKey,
                    Username = parsed.Uploader,
                    FileName = Path.GetFileName(item.StorageKey),
                    FileSize = item.Size,
                    MimeType = StorageService.InlineContentType(item.StorageKey) ?? "application/octet-stream",
                    ThumbnailState = StorageService.InlineContentType(item.StorageKey)?.StartsWith("video/") == true ? ThumbnailState.Pending : ThumbnailState.None,
                    VideoState = StorageService.InlineContentType(item.StorageKey)?.StartsWith("video/") == true ? ThumbnailState.Pending : ThumbnailState.None,
                    ConfirmedAt = new DateTimeOffset(item.LastModifiedUtc.ToUniversalTime())
                        .ToUnixTimeSeconds(),
                });
                imported++;
            }
            await db.SaveChangesAsync(ct);
        }
        while (!string.IsNullOrEmpty(continuationToken));

        if (imported > 0)
        {
            logger.LogInformation(
                "Adopted {Count} existing MinIO object(s) into lifecycle tracking.", imported);
        }
    }
}

/// <summary>New quota-limited reservations wait for a complete bucket inventory after startup.</summary>
public sealed class StorageInventoryState
{
    private volatile bool _ready;
    public bool IsReady => _ready;
    internal void MarkReady() => _ready = true;
}
