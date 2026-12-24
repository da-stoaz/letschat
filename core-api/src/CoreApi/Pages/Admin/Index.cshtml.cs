using System.Globalization;
using CoreApi.Data;
using CoreApi.Services;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc.RazorPages;
using Microsoft.EntityFrameworkCore;

namespace CoreApi.Pages.Admin;

[Authorize(Roles = DbInitializer.AdminRole)]
public sealed class IndexModel(
    UserManager<ApplicationUser> users, AppDbContext db,
    SystemConfigService config, StorageInventoryState inventory, VersionInfo version,
    StorageService storage, ILogger<IndexModel> logger) : PageModel
{
    public string? ComposeWarning => version.ComposeWarning;
    public Dictionary<AccountStatus, int> Accounts { get; private set; } = [];
    public int Total => Accounts.Values.Sum();
    public int PendingApproval => Accounts.GetValueOrDefault(AccountStatus.EmailVerified);
    public int Admins { get; private set; }
    public List<(DateTime Date, int Count)> Signups { get; private set; } = [];
    public List<ApplicationUser> PendingUsers { get; private set; } = [];
    public List<AuditLogEntry> RecentActivity { get; private set; } = [];
    public int StoredFiles { get; private set; }
    public int PendingUploads { get; private set; }
    public long StoredBytes { get; private set; }
    public long ReservedBytes { get; private set; }
    public bool InventoryReady => inventory.IsReady;
    public SystemConfig Settings => config.Current;
    public DateTime UpdatedAt { get; private set; }
    /// <summary>Where MinIO keeps the files, as configured. Not a health check of the NAS.</summary>
    public string FilesLocation { get; private set; } = "";
    public decimal StoragePercent => Settings.InstanceStorageLimitMiB > 0
        ? (StoredBytes + (decimal)ReservedBytes) / (Settings.InstanceStorageLimitMiB * 1048576m) * 100 : 0;

    /// <summary>A MiB limit from <see cref="SystemConfig"/>, where 0 means none.</summary>
    public static string Limit(long mib) => mib > 0 ? Bytes(mib * 1048576) : "Unlimited";

    public static string Bytes(long bytes) => bytes switch
    {
        >= 1073741824 => $"{bytes / 1073741824d:0.#} GiB",
        >= 1048576 => $"{bytes / 1048576d:0.#} MiB",
        >= 1024 => $"{bytes / 1024d:0.#} KiB",
        _ => $"{bytes} B"
    };
    public static string Percent(decimal value) => Math.Clamp(value, 0, 100).ToString("0.##", CultureInfo.InvariantCulture);

    public async Task OnGetAsync()
    {
        UpdatedAt = DateTime.UtcNow;
        var start = UpdatedAt.Date.AddDays(-13);
        var end = UpdatedAt.Date.AddDays(1);
        Accounts = await users.Users.GroupBy(u => u.Status)
            .Select(g => new { Status = g.Key, Count = g.Count() })
            .ToDictionaryAsync(g => g.Status, g => g.Count);
        Admins = await (from role in db.Roles
                        join membership in db.UserRoles on role.Id equals membership.RoleId
                        where role.Name == DbInitializer.AdminRole
                        select membership).CountAsync();
        var daily = await users.Users.Where(u => u.CreatedAtUtc >= start && u.CreatedAtUtc < end)
            .GroupBy(u => u.CreatedAtUtc.Date)
            .Select(g => new { Date = g.Key, Count = g.Count() })
            .ToDictionaryAsync(g => g.Date, g => g.Count);
        Signups = Enumerable.Range(0, 14).Select(i =>
            (start.AddDays(i), daily.GetValueOrDefault(start.AddDays(i)))).ToList();
        PendingUsers = await users.Users.AsNoTracking().Where(u => u.Status == AccountStatus.EmailVerified)
            .OrderBy(u => u.CreatedAtUtc).Take(4).ToListAsync();
        RecentActivity = await db.AuditLog.AsNoTracking().OrderByDescending(a => a.TimestampUtc)
            .ThenByDescending(a => a.Id).Take(5).ToListAsync();
        if (InventoryReady)
        {
            StoredFiles = await db.ConfirmedUploads.CountAsync();
            StoredBytes = await db.ConfirmedUploads.SumAsync(u => u.FileSize + u.VideoBytes);
            PendingUploads = await db.PendingUploads.CountAsync();
            ReservedBytes = await db.PendingUploads.SumAsync(u => u.FileSize);
        }
        FilesLocation = await FindFilesLocationAsync();
    }

    private async Task<string> FindFilesLocationAsync()
    {
        // The dashboard must open while MinIO is stopped or waiting for its NAS.
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(HttpContext?.RequestAborted ?? default);
        timeout.CancelAfter(TimeSpan.FromSeconds(2));
        try
        {
            return await storage.GetNasHostAsync(timeout.Token) is { } host ? $"NAS ({host})" : "This server";
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Could not ask MinIO where the files are stored");
            return "Unknown, file storage is not responding";
        }
    }
}
