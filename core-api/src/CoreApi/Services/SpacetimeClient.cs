using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Serialization;
using CoreApi.Configuration;
using Microsoft.AspNetCore.Identity;
using Microsoft.IdentityModel.Tokens;

namespace CoreApi.Services;

/// <summary>
/// Thin HTTP wrapper that lets core-api read tables and call reducers on the
/// SpacetimeDB chat-domain module. Used by the admin panel for instance-admin
/// surfaces (currently: space-create-policy) where the source of truth lives
/// in SpacetimeDB rather than Postgres.
///
/// <para>
/// Authenticates with the module owner's long-lived bearer token configured via
/// <see cref="ServiceOptions.SpacetimeServiceToken"/>. The module's
/// <c>init</c> reducer gives that publisher identity its dedicated admin row —
/// see the <c>SPACETIMEDB_SERVICE_TOKEN</c> doc comment on
/// <see cref="ServiceOptions"/>.
/// </para>
/// </summary>
public sealed class SpacetimeClient(
    IHttpClientFactory httpFactory,
    ServiceOptions options,
    SpacetimeTokenService tokens,
    IServiceScopeFactory scopes,
    ILogger<SpacetimeClient> logger)
{
    private const string ClientName = "spacetimedb";
    internal const string StorageCleanupAuthorizationSentinel = "__letschat_cleanup_authorized__";
    /// <summary>
    /// Builds the ordered list of credentials an admin reducer call may be signed
    /// with. Which one actually holds admin changes across the OIDC identity
    /// migration, so both are offered and the caller tries them in turn.
    ///
    /// <para>
    /// <b>1. The configured <see cref="ServiceOptions.SpacetimeServiceToken"/></b>
    /// — the explicitly provisioned bootstrap credential. It is the one that holds
    /// admin <em>before</em> the migration runs, and indefinitely if it belongs to
    /// a dedicated service identity rather than a user account.
    /// </para>
    ///
    /// <para>
    /// <b>2. Freshly minted tokens for ASP.NET <c>Admin</c>-role accounts</b> —
    /// core-api is the OIDC issuer, so it can mint for any account; the resulting
    /// identity is <c>derive(account.Id)</c>, exactly what that account's module
    /// <c>User</c> row carries <em>after</em> the re-key. This is what survives the
    /// migration stranding a static token that was minted against a user's
    /// pre-OIDC identity (that identity loses its <c>User</c> row, so it is no
    /// longer admin). Every admin is offered because only those that have actually
    /// signed into the client have a module <c>User</c> row at all.
    /// </para>
    ///
    /// <para>Empty when neither exists — callers no-op rather than firing an
    /// unauthenticated call.</para>
    /// </summary>
    private async Task<IReadOnlyList<string>> ResolveAdminTokensAsync()
    {
        var candidates = new List<string>();

        // 1. The explicitly provisioned bootstrap credential. Correct before the
        //    identity migration (and forever, if it's a dedicated service identity
        //    rather than a user account's token).
        if (ServiceToken() is { } serviceToken)
        {
            candidates.Add(serviceToken);
        }

        // 2. Freshly minted tokens for accounts holding the ASP.NET Admin role.
        //    Their identity is derive(account.Id) — the identity that account's
        //    module User row carries after the migration — so this is the path
        //    that keeps working once a re-key strands a user-account-derived
        //    static token. Several admins may exist and only some have a module
        //    User row (an admin-panel-only account never registered one), so all
        //    are offered.
        try
        {
            using var scope = scopes.CreateScope();
            var users = scope.ServiceProvider
                .GetRequiredService<UserManager<Data.ApplicationUser>>();
            foreach (var admin in await users.GetUsersInRoleAsync(DbInitializer.AdminRole))
            {
                candidates.Add(tokens.Mint(admin.Id, admin.TokenGeneration));
            }
        }
        catch
        {
            // Identity store unavailable (e.g. very early startup) — the
            // configured token above still stands on its own.
        }

        return candidates;
    }

    /// <summary>
    /// Calls an admin-gated reducer, trying each available admin credential until
    /// one is accepted. A credential the module rejects as non-admin (401/403) is
    /// skipped rather than surfaced — this is what makes admin operations
    /// self-healing across the identity migration, where which credential holds
    /// admin changes. Any other failure, or exhausting all credentials, throws.
    /// </summary>
    private async Task<string> PostAdminReducerAsync(string reducer, object args, CancellationToken ct)
    {
        var candidates = await ResolveAdminTokensAsync();
        if (candidates.Count == 0)
        {
            throw new InvalidOperationException(
                $"No SpacetimeDB admin credential available for {reducer} (no Admin account to "
                + "mint for, and SPACETIMEDB_SERVICE_TOKEN is unset). See ServiceOptions.");
        }

        var http = httpFactory.CreateClient(ClientName);
        var url = $"{options.SpacetimeHttpUrl.TrimEnd('/')}/v1/database/{options.SpacetimeModuleName}/call/{reducer}";
        string lastBody = string.Empty;
        var lastStatus = 0;

        foreach (var token in candidates)
        {
            using var request = new HttpRequestMessage(HttpMethod.Post, url)
            {
                Content = ReducerArgs(args),
            };
            request.Headers.Authorization = new("Bearer", token);

            var response = await http.SendAsync(request, ct);
            if (response.IsSuccessStatusCode)
            {
                return token;
            }

            lastStatus = (int)response.StatusCode;
            lastBody = await response.Content.ReadAsStringAsync(ct);

            // Only retry the next credential when THIS one was rejected for lack
            // of permission. Matching is deliberately narrow — the module answers
            // a failed `require_system_admin` with "instance admin permission
            // required" (as a 530 reducer error, not a 401). A broader match (e.g.
            // any body containing "admin") would treat a genuine failure of
            // `set_user_admin` as an auth problem and burn every credential on it.
            var isAuthFailure = lastStatus is 401 or 403
                || lastBody.Contains("permission required", StringComparison.OrdinalIgnoreCase);
            if (!isAuthFailure)
            {
                break;
            }
        }

        throw new InvalidOperationException(
            $"SpacetimeDB rejected {reducer} ({lastStatus}) with all {candidates.Count} "
            + $"admin credential(s): {lastBody}");
    }

    private static readonly JsonSerializerOptions JsonOpts = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
    };

    /// <summary>
    /// Serialises reducer args as a JSON body with a bare <c>application/json</c>
    /// content type. SpacetimeDB's <c>/call</c> endpoint returns 415 when the
    /// media type carries a <c>charset</c> parameter (which <c>JsonContent</c>
    /// adds by default), so it's stripped here.
    /// </summary>
    private static JsonContent ReducerArgs(object args)
    {
        var content = JsonContent.Create(args, options: JsonOpts);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/json");
        return content;
    }

    public bool IsConfigured => ServiceToken() is not null;

    /// <summary>
    /// The module owner's credential: <c>SPACETIMEDB_SERVICE_TOKEN</c> if set,
    /// otherwise read from module-init's <c>cli.toml</c>. Read on every call,
    /// because on a fresh install that file appears only after core-api started.
    /// </summary>
    private string? ServiceToken() =>
        options.SpacetimeServiceToken ?? ReadCliToken(options.SpacetimeServiceTokenFile);

    private static string? ReadCliToken(string? path)
    {
        try
        {
            return path is not null && File.Exists(path) ? ParseCliToken(File.ReadAllText(path)) : null;
        }
        catch (IOException)
        {
            return null; // mid-write by module-init; the next attempt reads it
        }
    }

    /// <summary>The <c>spacetimedb_token = "…"</c> entry of a <c>spacetime</c> CLI config.</summary>
    internal static string? ParseCliToken(string toml)
    {
        foreach (var raw in toml.Split('\n'))
        {
            var line = raw.Trim();
            var eq = line.IndexOf('=');
            if (eq < 0 || line[..eq].Trim() != "spacetimedb_token")
            {
                continue;
            }
            var value = line[(eq + 1)..].Trim().Trim('"');
            return value.Length > 0 ? value : null;
        }
        return null;
    }

    /// <summary>The <c>hex_identity</c> claim of a SpacetimeDB-issued token, or null.</summary>
    internal static string? IdentityOfToken(string token)
    {
        var parts = token.Trim().Split('.');
        if (parts.Length != 3)
        {
            return null;
        }
        try
        {
            using var payload = JsonDocument.Parse(Base64UrlEncoder.DecodeBytes(parts[1]));
            return payload.RootElement.ValueKind == JsonValueKind.Object
                && payload.RootElement.TryGetProperty("hex_identity", out var hex)
                && hex.ValueKind == JsonValueKind.String && hex.GetString() is { Length: 64 } id && id.All(Uri.IsHexDigit)
                ? id.ToLowerInvariant()
                : null;
        }
        catch (Exception ex) when (ex is JsonException or FormatException or ArgumentException)
        {
            return null;
        }
    }

    private string? _registeredArchiveIdentity;

    /// <summary>
    /// Registers the archive-worker's identity (read from its persisted token)
    /// as the module's archive service. Returns false while that token does not
    /// exist yet (the worker has not started) or no admin credential is available.
    /// Idempotent: re-registering the same identity changes nothing.
    /// </summary>
    public async Task<bool> RegisterArchiveServiceAsync(CancellationToken ct = default)
    {
        var path = options.ArchiveWorkerTokenFile;
        if (path is null || !File.Exists(path))
        {
            return false;
        }
        var identity = IdentityOfToken(await File.ReadAllTextAsync(path, ct))
            ?? throw new InvalidOperationException($"{path} does not hold a SpacetimeDB token.");
        if (identity == _registeredArchiveIdentity) return true;
        if ((await ResolveAdminTokensAsync()).Count == 0) return false;

        // set_archive_service_identity(Identity): an Identity is a one-field
        // product, so the single argument is ["0x<hex>"].
        await PostAdminReducerAsync(
            "set_archive_service_identity", new List<object> { new[] { "0x" + identity } }, ct);
        _registeredArchiveIdentity = identity;
        logger.LogInformation("Registered archive-worker identity {Identity}.", identity);
        return true;
    }

    /// <summary>
    /// Authorizes a LiveKit voice room by checking — <em>as the user</em> — that
    /// the module admitted them. The <c>join_voice_channel</c> /
    /// <c>join_dm_voice</c> reducers enforce membership, moderator-only, friend
    /// and block rules and insert a voice-presence row only for callers they
    /// admit; that row is visible to the user through the public
    /// <c>my_voice_participants</c> / <c>my_dm_voice_participants</c> views. No
    /// row → the user was never admitted, so no token is minted.
    ///
    /// <para>
    /// Queries SpacetimeDB's <c>/sql</c> endpoint as the account itself, so
    /// row-level visibility is exactly what the client sees. The access token is
    /// minted here from <paramref name="accountId"/> rather than taken from the
    /// caller: core-api is the OIDC issuer, tokens are never stored, and minting
    /// in one place means no caller can authorize a room against the wrong
    /// credential.
    /// </para>
    ///
    /// <para>
    /// Never issues a token it could not authorize, but distinguishes the two
    /// ways that happens: <see cref="VoicePresence.Denied"/> means the module
    /// answered and the caller is not in the room; <see cref="VoicePresence.Unavailable"/>
    /// means the module never answered, so there is no authorization decision to
    /// report. Collapsing the second into the first is what makes an unreachable
    /// database indistinguishable from a permission problem — see the endpoint.
    /// </para>
    /// </summary>
    /// <param name="accountId">
    /// The ASP.NET Identity account id. <c>derive(accountId)</c> is the
    /// SpacetimeDB identity the minted token resolves to, so it must be the same
    /// account <paramref name="userIdentity"/> belongs to.
    /// </param>
    public async Task<VoicePresence> HasVoicePresenceAsync(
        string accountId,
        string userIdentity,
        VoiceRoom room,
        CancellationToken ct = default)
    {
        // The client awaits the join reducer's commit before asking for a token, but
        // committed is not the same as readable: this /sql view can still be a beat
        // behind, so the very first join legitimately finds no row and gets refused.
        // That refusal is worse than it looks — the client's failure path deletes its
        // presence row, and if the user immediately retries, that late cleanup lands
        // on the retry's row and leaves them connected to LiveKit with no presence at
        // all. Re-read a few times before concluding the row isn't there. This does
        // not weaken the gate: a user who was never admitted still finds nothing, no
        // matter how often we look.
        var outcome = VoicePresence.Denied;
        for (var attempt = 0; ; attempt++)
        {
            outcome = await QueryVoicePresenceAsync(accountId, userIdentity, room, ct);
            if (outcome == VoicePresence.Admitted)
            {
                return outcome;
            }
            if (attempt >= PresenceReadAttempts - 1)
            {
                break;
            }
            await Task.Delay(PresenceReadRetryDelay, ct);
        }

        if (outcome == VoicePresence.Unavailable)
        {
            // NOT a refusal — we never got an answer to refuse on. Error rather than
            // Information because this is always an operator fault (SpacetimeDB down,
            // or SPACETIMEDB_HTTP_URL pointing at something that isn't it), and it
            // takes out every voice join on the instance until it is fixed.
            logger.LogError(
                "Voice presence UNRESOLVED for room={Room}: SpacetimeDB at {Url} did not answer "
                + "in {Attempts} attempts. No voice token can be authorized until this is fixed.",
                RoomDescription(room), options.SpacetimeHttpUrl, PresenceReadAttempts);
            return outcome;
        }

        // A genuine, final refusal — not the retry loop still finding nothing
        // on an early pass. Logged (rather than only surfaced as a 403) so a
        // real incident is diagnosable from normal logs instead of needing
        // ad-hoc Console output added under pressure.
        //
        // Deliberately the SpacetimeDB identity here, never accountId (the
        // ASP.NET Identity primary key): the identity is public — every client
        // in a room already sees it, and it's what SpacetimeDB's own connection
        // logs use, so this line actually cross-references. accountId is an
        // internal key with no reason to ever reach a log.
        var normalizedIdentity = NormalizeIdentityHex(userIdentity);
        logger.LogInformation(
            "Voice presence refused: identity={IdentityPrefix}… room={Room} attempts={Attempts}",
            normalizedIdentity[..Math.Min(8, normalizedIdentity.Length)],
            RoomDescription(room), PresenceReadAttempts);
        return outcome;
    }

    /// <summary>
    /// One cheap request that proves only one thing: core-api can open a
    /// connection to the configured SpacetimeDB address. Returns <c>null</c> when
    /// it can, or the transport failure's message when it cannot.
    ///
    /// <para>
    /// Any HTTP answer counts as reachable, including 404 — the status is
    /// deliberately ignored, because a wrong path still proves the host resolves
    /// and accepts connections, and this must not start failing if SpacetimeDB
    /// renames an endpoint. Startup only; never on a request path.
    /// </para>
    /// </summary>
    public async Task<string?> ProbeUnreachableReasonAsync(CancellationToken ct = default)
    {
        var http = httpFactory.CreateClient(ClientName);
        try
        {
            using var response = await http.GetAsync(
                $"{options.SpacetimeHttpUrl.TrimEnd('/')}/v1/ping", ct);
            return null;
        }
        catch (Exception ex)
        {
            return ex.Message;
        }
    }

    /// <summary>A log-safe room descriptor — no full identities in the log line.</summary>
    private static string RoomDescription(VoiceRoom room) =>
        room.IsDm ? $"dm:{room.RoomKey[..Math.Min(12, room.RoomKey.Length)]}…"
        : room.IsGroup ? $"group:{room.ChannelId}"
        : $"channel:{room.ChannelId}";

    /// <summary>Total reads before refusing; see <see cref="HasVoicePresenceAsync"/>.</summary>
    private const int PresenceReadAttempts = 3;

    /// <summary>Gap between reads — comfortably over the observed replication lag.</summary>
    private static readonly TimeSpan PresenceReadRetryDelay = TimeSpan.FromMilliseconds(120);

    private async Task<VoicePresence> QueryVoicePresenceAsync(
        string accountId,
        string userIdentity,
        VoiceRoom room,
        CancellationToken ct)
    {
        // room.ChannelId is numeric and room.RoomKey is validated by VoiceRoom,
        // so neither can carry SQL injection.
        var sql = room.IsDm
            ? $"SELECT user_identity FROM my_dm_voice_participants WHERE room_key = '{room.RoomKey}'"
            : room.IsGroup
            ? $"SELECT user_identity FROM my_group_voice_participants WHERE group_id = {room.ChannelId}"
            : $"SELECT user_identity FROM my_voice_participants WHERE channel_id = {room.ChannelId}";

        var rows = await QueryAsUserAsync(accountId, sql, $"voice presence room={RoomDescription(room)}", ct);
        if (rows is null)
        {
            return VoicePresence.Unavailable;
        }

        var me = NormalizeIdentityHex(userIdentity);
        foreach (var row in rows)
        {
            if (row.Count > 0 && NormalizeIdentityHex(IdentityText(row[0])) == me)
            {
                return VoicePresence.Admitted;
            }
        }

        return VoicePresence.Denied;
    }

    /// <summary>
    /// Runs one <c>/sql</c> statement <em>as the account</em>, so the rows are
    /// exactly what that user's <c>my_*</c> views show them — the same gate the
    /// client lives behind. The bearer is minted here from
    /// <paramref name="accountId"/> for the reasons <see cref="HasVoicePresenceAsync"/>
    /// gives.
    /// </summary>
    /// <returns>
    /// The rows, or <c>null</c> when SpacetimeDB never answered (transport
    /// error, non-2xx, unparseable body). Callers must treat <c>null</c> as
    /// "unknown" and fail closed on it, never as "no rows".
    /// </returns>
    /// <param name="what">Log-safe description of the query for the failure lines.</param>
    public async Task<List<List<JsonElement>>?> QueryAsUserAsync(
        string accountId, string sql, string what, CancellationToken ct = default)
    {
        var http = httpFactory.CreateClient(ClientName);
        var url = $"{options.SpacetimeHttpUrl.TrimEnd('/')}/v1/database/{options.SpacetimeModuleName}/sql";
        using var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(sql),
        };
        request.Headers.Authorization = new("Bearer", tokens.Mint(accountId));

        HttpResponseMessage response;
        try
        {
            response = await http.SendAsync(request, ct);
        }
        catch (Exception ex)
        {
            // The URL is in the message on purpose: the one production outage this
            // ever caused was a compose file that never passed SPACETIMEDB_HTTP_URL,
            // leaving it on its dev default of localhost inside the container.
            logger.LogWarning(ex, "SpacetimeDB query transport error for {What} (url={Url})", what, url);
            return null;
        }

        if (!response.IsSuccessStatusCode)
        {
            logger.LogWarning(
                "SpacetimeDB query got {Status} for {What}", (int)response.StatusCode, what);
            return null;
        }

        return await ReadSqlRowsAsync(response, ct);
    }

    /// <summary>
    /// Atomically claims candidate object keys which currently have no chat
    /// reference, then returns the claims through an admin-only view. Reference
    /// reducers reject claimed keys, so a key cannot become live between this
    /// decision and MinIO deletion. The protected view must return its
    /// authorization sentinel before an empty set is trusted. <c>null</c> means
    /// unknown and makes the storage collector fail closed.
    /// </summary>
    public async Task<HashSet<string>?> ClaimUnreferencedStorageAsync(
        IReadOnlyCollection<string> storageKeys, CancellationToken ct = default)
    {
        if (storageKeys.Count == 0)
        {
            return [];
        }

        string claimToken;
        var batchId = Guid.NewGuid().ToString("N");
        try
        {
            claimToken = await PostAdminReducerAsync(
                "claim_unreferenced_storage",
                new List<object> { batchId, storageKeys.ToArray() },
                ct);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex,
                "SpacetimeDB could not claim unreferenced storage; no objects will be deleted.");
            return null;
        }

        static string Quote(string value) => $"'{value.Replace("'", "''", StringComparison.Ordinal)}'";
        var wanted = storageKeys
            .Append(StorageCleanupAuthorizationSentinel)
            .Select(key => $"storage_key = {Quote(key)}");
        var sql = "SELECT storage_key FROM storage_deletion_claims_for_cleanup WHERE "
            + string.Join(" OR ", wanted);
        var url = $"{options.SpacetimeHttpUrl.TrimEnd('/')}/v1/database/{options.SpacetimeModuleName}/sql";
        var http = httpFactory.CreateClient(ClientName);

        using var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = new StringContent(sql),
        };
        request.Headers.Authorization = new("Bearer", claimToken);

        try
        {
            using var response = await http.SendAsync(request, ct);
            if (!response.IsSuccessStatusCode)
            {
                logger.LogWarning(
                    "SpacetimeDB storage-claim view returned {Status}; no objects will be deleted.",
                    (int)response.StatusCode);
                return null;
            }

            var rows = await ReadSqlRowsAsync(response, ct);
            if (rows is null)
            {
                logger.LogWarning(
                    "SpacetimeDB storage-claim view returned malformed data; no objects will be deleted.");
                return null;
            }
            var found = rows
                .Where(row => row.Count > 0 && row[0].ValueKind == JsonValueKind.String)
                .Select(row => row[0].GetString()!)
                .ToHashSet(StringComparer.Ordinal);
            if (!found.Remove(StorageCleanupAuthorizationSentinel))
            {
                logger.LogWarning(
                    "SpacetimeDB storage-claim view omitted its sentinel; no objects will be deleted.");
                return null;
            }
            return found;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "SpacetimeDB storage-claim query failed; no objects will be deleted.");
        }

        return null;
    }

    /// <summary>
    /// Ensures the module's derived object-reference table represents all live
    /// rows before each cleanup sweep. The module makes this a cheap no-op
    /// while ready; checking every sweep also detects restores with no objects
    /// eligible for cleanup, without a core-api restart.
    /// </summary>
    public async Task<bool> EnsureStorageReferencesReadyAsync(CancellationToken ct = default)
    {
        try
        {
            await PostAdminReducerAsync("rebuild_storage_references", Array.Empty<object>(), ct);
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex,
                "Could not rebuild SpacetimeDB storage references; no objects will be deleted.");
            return false;
        }
    }

    /// <summary>
    /// Asks the module to lift the indefinite cleanup fence its <c>init</c> sets
    /// (BUG_ANALYSIS D7). The module decides: it releases only when no retained
    /// object predates <c>init</c> — a fresh install — and refuses after a
    /// <c>--delete-data</c> under existing attachments until the archive restore
    /// replaces the fence. <c>true</c> once the fence is settled either way;
    /// <c>false</c> means ask again next sweep.
    /// </summary>
    /// <param name="oldestObjectAtUnixSeconds">Oldest retained object, or <c>null</c> for none.</param>
    public async Task<bool> ReleaseStorageInitFenceAsync(long? oldestObjectAtUnixSeconds, CancellationToken ct = default)
    {
        // Option<Timestamp>: a Timestamp is a one-field product of i64 micros.
        object oldest = oldestObjectAtUnixSeconds is { } seconds
            ? new Dictionary<string, object> { ["some"] = new[] { seconds * 1_000_000 } }
            : new Dictionary<string, object> { ["none"] = Array.Empty<object>() };
        try
        {
            await PostAdminReducerAsync("release_storage_init_fence", new List<object> { oldest }, ct);
            return true;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Storage cleanup stays fenced after a database initialization; will retry.");
            return false;
        }
    }

    /// <summary>One statement's result from the SpacetimeDB <c>/sql</c> endpoint.</summary>
    private sealed record SqlStatementResult(List<List<JsonElement>>? Rows);

    /// <summary>
    /// Reads the first statement's rows from a SpacetimeDB <c>/sql</c> response,
    /// which is <c>[{ "schema": …, "rows": [[<col>, …], …], … }]</c>. Returns
    /// <c>null</c> (so callers fail safe) on a malformed body.
    /// </summary>
    private static async Task<List<List<JsonElement>>?> ReadSqlRowsAsync(
        HttpResponseMessage response, CancellationToken ct)
    {
        try
        {
            var results = await response.Content.ReadFromJsonAsync<List<SqlStatementResult>>(JsonOpts, ct);
            return results?.FirstOrDefault()?.Rows;
        }
        catch
        {
            return null;
        }
    }

    /// <summary>
    /// Pulls the hex string out of a SpacetimeDB <c>Identity</c> SQL value, which
    /// arrives wrapped as a single-element array (<c>["0x.."]</c>); also tolerant
    /// of a bare string or object-wrapped form.
    /// </summary>
    private static string IdentityText(JsonElement element)
    {
        switch (element.ValueKind)
        {
            case JsonValueKind.String:
                return element.GetString() ?? string.Empty;
            case JsonValueKind.Array:
                foreach (var item in element.EnumerateArray())
                {
                    var text = IdentityText(item);
                    if (text.Length > 0)
                    {
                        return text;
                    }
                }
                return string.Empty;
            case JsonValueKind.Object:
                foreach (var property in element.EnumerateObject())
                {
                    var text = IdentityText(property.Value);
                    if (text.Length > 0)
                    {
                        return text;
                    }
                }
                return string.Empty;
            default:
                return element.GetRawText();
        }
    }

    /// <summary>
    /// Lower-cases, trims and drops a leading <c>0x</c> so identities compare
    /// regardless of form — the module's SQL output carries the prefix, the
    /// Identity store does not.
    /// </summary>
    internal static string NormalizeIdentityHex(string raw)
    {
        var value = raw.Trim().ToLowerInvariant();
        return value.StartsWith("0x", StringComparison.Ordinal) ? value[2..] : value;
    }

    /// <summary>
    /// The space name a shared invite link may show (module procedure
    /// <c>invite_preview</c>), or <c>null</c> for an unknown, used-up,
    /// username-restricted or expired invite, an older module without the
    /// procedure, or SpacetimeDB not answering. Callers render a generic card.
    /// </summary>
    public async Task<string?> GetInvitePreviewAsync(string token, CancellationToken ct = default)
    {
        var http = httpFactory.CreateClient(ClientName);
        var url = $"{options.SpacetimeHttpUrl.TrimEnd('/')}/v1/database/{options.SpacetimeModuleName}/call/invite_preview";
        using var request = new HttpRequestMessage(HttpMethod.Post, url) { Content = ReducerArgs(new[] { token }) };
        // A fixed subject that no account id (a GUID) can collide with; the
        // procedure needs no account, this only avoids an anonymous identity per call.
        request.Headers.Authorization = new("Bearer", tokens.Mint("invite-preview"));
        try
        {
            using var response = await http.SendAsync(request, ct);
            if (!response.IsSuccessStatusCode) return null;
            // Option<String> is the SATS sum [0, "name"] (some) or [1, []] (none).
            var value = await response.Content.ReadFromJsonAsync<JsonElement>(JsonOpts, ct);
            return value.ValueKind == JsonValueKind.Array && value.GetArrayLength() == 2
                && value[0].ValueKind == JsonValueKind.Number && value[0].GetInt32() == 0
                && value[1].ValueKind == JsonValueKind.String
                ? value[1].GetString()
                : null;
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException or TaskCanceledException)
        {
            logger.LogWarning(ex, "Invite preview lookup failed");
            return null;
        }
    }

    /// <summary>Reads the current <c>space_create_policy</c> from the module's settings row.</summary>
    public async Task<SpaceCreatePolicy> GetSpaceCreatePolicyAsync(CancellationToken ct = default)
    {
        // system_settings is a public table — readable without auth.
        var http = httpFactory.CreateClient(ClientName);
        var url = $"{options.SpacetimeHttpUrl.TrimEnd('/')}/v1/database/{options.SpacetimeModuleName}/sql";
        HttpResponseMessage response;
        try
        {
            response = await http.PostAsync(
                url,
                new StringContent("SELECT space_create_policy FROM system_settings"),
                ct);
        }
        catch
        {
            return SpaceCreatePolicy.Anyone;
        }

        if (!response.IsSuccessStatusCode)
        {
            return SpaceCreatePolicy.Anyone;
        }

        var rows = await ReadSqlRowsAsync(response, ct);
        var value = rows?.FirstOrDefault()?.FirstOrDefault();
        return value is null ? SpaceCreatePolicy.Anyone : ParseSpaceCreatePolicy(value.Value);
    }

    /// <summary>
    /// Decodes the <c>space_create_policy</c> column. SpacetimeDB's SATS-JSON
    /// encodes a sum (enum) value as <c>[tag, body]</c>, and the module declares
    /// the variants in the order <c>[anyone, adminsOnly]</c> — so tag 1 is
    /// admins-only. Older SpacetimeDB builds used a named-object form
    /// (<c>{ "adminsOnly": [] }</c>), which is still accepted.
    /// </summary>
    private static SpaceCreatePolicy ParseSpaceCreatePolicy(JsonElement value)
    {
        if (value.ValueKind == JsonValueKind.Array)
        {
            foreach (var tag in value.EnumerateArray())
            {
                if (tag.ValueKind == JsonValueKind.Number && tag.TryGetInt32(out var index))
                {
                    return index == 1 ? SpaceCreatePolicy.AdminsOnly : SpaceCreatePolicy.Anyone;
                }

                break;
            }
        }
        else if (value.ValueKind == JsonValueKind.Object)
        {
            foreach (var prop in value.EnumerateObject())
            {
                if (prop.NameEquals("adminsOnly")) return SpaceCreatePolicy.AdminsOnly;
                if (prop.NameEquals("anyone")) return SpaceCreatePolicy.Anyone;
            }
        }

        return SpaceCreatePolicy.Anyone;
    }

    /// <summary>
    /// Calls the <c>set_space_create_policy</c> reducer. Throws if no admin
    /// credential is available or SpacetimeDB rejects the call with all of them.
    /// </summary>
    public async Task SetSpaceCreatePolicyAsync(SpaceCreatePolicy policy, CancellationToken ct = default)
    {
        // SpacetimeDB's reducer-call body is a JSON array of args, one per
        // parameter. The enum variant is `{ "anyone": [] }` or `{ "adminsOnly": [] }`.
        var variantName = policy == SpaceCreatePolicy.AdminsOnly ? "adminsOnly" : "anyone";
        var args = new List<object> { new Dictionary<string, object>
        {
            [variantName] = Array.Empty<object>(),
        }};

        await PostAdminReducerAsync("set_space_create_policy", args, ct);
    }

    /// <summary>
    /// Pushes a user's instance-admin flag onto their SpacetimeDB <c>User</c> row
    /// via the <c>set_user_admin</c> reducer, keeping the chat-domain admin gate
    /// in sync with the ASP.NET Identity <c>Admin</c> role.
    ///
    /// <para>
    /// No-ops (returns <c>false</c>) when no admin credential is available.
    /// Returns <c>true</c> when the reducer was called; throws if SpacetimeDB
    /// rejects it with every credential. Grants for targets that have not yet
    /// registered are retained by the module and consumed by <c>register_user</c>.
    /// </para>
    /// </summary>
    public async Task<bool> SyncUserAdminAsync(
        string? spacetimeIdentity, bool isAdmin, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(spacetimeIdentity))
        {
            return false;
        }

        if ((await ResolveAdminTokensAsync()).Count == 0)
        {
            return false;
        }

        // SpacetimeDB encodes an `Identity` arg as a 1-element tuple of its hex
        // string: set_user_admin(target, is_admin) → [["0x<hex>"], <bool>].
        var hex = spacetimeIdentity.StartsWith("0x", StringComparison.OrdinalIgnoreCase)
            ? spacetimeIdentity
            : "0x" + spacetimeIdentity;
        var args = new List<object> { new[] { hex }, isAdmin };

        await PostAdminReducerAsync("set_user_admin", args, ct);
        return true;
    }

    /// <summary>
    /// Pins this instance's OIDC issuer in the SpacetimeDB module, so the module
    /// only lets tokens core-api actually signed create an account.
    ///
    /// <para>
    /// SpacetimeDB hands an identity to anyone who asks and the module can only
    /// see <c>ctx.sender()</c>, so without this the chat WebSocket is an open
    /// side door around every account control enforced on the HTTP path
    /// (registration closed, e-mail unconfirmed, admin approval, disabled).
    /// The module's <c>register_user</c> reducer compares the caller's <c>iss</c>
    /// claim against the value pinned here; everything else needs a
    /// <c>User</c> row, which only <c>register_user</c> creates.
    /// </para>
    ///
    /// <para>
    /// Best-effort and idempotent, and it needs an admin credential. The module
    /// owner receives that credential during <c>init</c>; core-api uses it when
    /// <c>SPACETIMEDB_SERVICE_TOKEN</c> is configured. This is called both at
    /// startup and whenever an admin signs in; later calls are skipped via
    /// <see cref="_trustedIssuerPinned"/>. Until it succeeds the module rejects
    /// new registrations.
    /// </para>
    ///
    /// <para>Returns <c>true</c> if the issuer is pinned (now or earlier).</para>
    /// </summary>
    public async Task<bool> PinTrustedIssuerAsync(CancellationToken ct = default)
    {
        if (Volatile.Read(ref _trustedIssuerPinned))
        {
            return true;
        }

        if ((await ResolveAdminTokensAsync()).Count == 0)
        {
            return false;
        }

        // set_trusted_issuer(Option<String>). SATS-JSON encodes `Some(v)` as
        // `{ "some": v }` (and `None` as `{ "none": [] }`).
        var args = new List<object> { new Dictionary<string, object>
        {
            ["some"] = options.SpacetimeOidcIssuer,
        }};

        await PostAdminReducerAsync("set_trusted_issuer", args, ct);
        Volatile.Write(ref _trustedIssuerPinned, true);
        logger.LogInformation(
            "Pinned SpacetimeDB trusted issuer to {Issuer}.", options.SpacetimeOidcIssuer);
        return true;
    }

    /// <summary>
    /// Set once <see cref="PinTrustedIssuerAsync"/> has succeeded, so the retry
    /// on every admin sign-in costs nothing after the first. Instance state on a
    /// singleton; a lost race only means one redundant (idempotent) reducer call.
    /// </summary>
    private bool _trustedIssuerPinned;

    /// <summary>
    /// Pushes an account's chat-side access state onto its module <c>User</c>
    /// row via the <c>admin_set_account_access</c> reducer: whether it is
    /// suspended, and the lowest token generation it still accepts.
    ///
    /// <para>
    /// No-ops (returns <c>false</c>) when no admin credential is available or
    /// the account has no SpacetimeDB identity. Throws if SpacetimeDB rejects
    /// the call, so <see cref="AccountAccessService"/> can log it — the reducer
    /// itself no-ops for an account that never registered in chat, so a throw
    /// really does mean something went wrong.
    /// </para>
    /// </summary>
    public async Task<bool> SetAccountAccessAsync(
        string? spacetimeIdentity,
        bool suspended,
        long minTokenGeneration,
        CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(spacetimeIdentity))
        {
            return false;
        }

        if ((await ResolveAdminTokensAsync()).Count == 0)
        {
            return false;
        }

        // admin_set_account_access(target, suspended, min_token_generation) —
        // an Identity arg is a 1-element tuple of its hex string.
        var hex = spacetimeIdentity.StartsWith("0x", StringComparison.OrdinalIgnoreCase)
            ? spacetimeIdentity
            : "0x" + spacetimeIdentity;
        var args = new List<object> { new[] { hex }, suspended, minTokenGeneration };

        await PostAdminReducerAsync("admin_set_account_access", args, ct);
        return true;
    }

    /// <summary>
    /// Drives the OIDC identity-inversion migration in SpacetimeDB: re-keys every
    /// durable row from each <c>old</c> identity to its <c>new</c> derived one via
    /// the admin-gated <c>rekey_identities</c> reducer, in a single transaction.
    /// Throws if the service token is unset or SpacetimeDB rejects the call, so the
    /// caller can defer (and retry) rather than half-migrate.
    /// </summary>
    public async Task RekeyIdentitiesAsync(
        IReadOnlyCollection<(string OldHex, string NewHex)> pairs, CancellationToken ct = default)
    {
        // Deliberately the STATIC token, not ResolveAdminTokenAsync(): before the
        // migration runs, the module's admin User row still sits on the account's
        // pre-OIDC identity, so a freshly minted (derived-identity) token isn't
        // admin yet. The configured bootstrap token is the credential that still
        // holds admin at this moment. Afterwards, admin ops switch to minted
        // tokens automatically and this token is no longer needed.
        var serviceToken = ServiceToken() ?? throw new InvalidOperationException(
            "No module-owner token (SPACETIMEDB_SERVICE_TOKEN or SPACETIMEDB_SERVICE_TOKEN_FILE); "
            + "cannot run the identity migration.");
        if (pairs.Count == 0)
        {
            return;
        }

        static string Hex(string h) =>
            h.StartsWith("0x", StringComparison.OrdinalIgnoreCase) ? h : "0x" + h;

        // rekey_identities(Vec<IdentityRemap{old,new}>). SATS-JSON: an Identity is
        // a 1-field product -> ["0x<hex>"]; IdentityRemap is a 2-field product ->
        // [old, new]; the single Vec arg wraps the list.
        var remaps = pairs
            .Select(p => new object[] { new[] { Hex(p.OldHex) }, new[] { Hex(p.NewHex) } })
            .ToList();
        var args = new List<object> { remaps };

        var http = httpFactory.CreateClient(ClientName);
        var url = $"{options.SpacetimeHttpUrl.TrimEnd('/')}/v1/database/{options.SpacetimeModuleName}/call/rekey_identities";
        using var request = new HttpRequestMessage(HttpMethod.Post, url)
        {
            Content = ReducerArgs(args),
        };
        request.Headers.Authorization = new("Bearer", serviceToken);

        var response = await http.SendAsync(request, ct);
        if (!response.IsSuccessStatusCode)
        {
            var body = await response.Content.ReadAsStringAsync(ct);
            throw new InvalidOperationException(
                $"SpacetimeDB rejected rekey_identities ({(int)response.StatusCode}): {body}");
        }
    }
}

/// <summary>Mirrors the SpacetimeDB <c>SpaceCreatePolicy</c> enum.</summary>
public enum SpaceCreatePolicy
{
    Anyone,
    AdminsOnly,
}
