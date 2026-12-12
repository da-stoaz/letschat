namespace CoreApi.Models;

// ── Request / response DTOs ──────────────────────────────────────────────────
//
// Property names are PascalCase; the camelCase JSON policy maps them to the
// camelCase wire format the desktop client already sends and expects. These
// shapes mirror the legacy Rust handlers exactly.

// The SpacetimeDB identity/token are no longer client-supplied — core-api
// derives the identity from the account id and mints the token itself.
public sealed record RegisterRequest(
    string Username,
    string DisplayName,
    string Password,
    string? Email = null);

/// <summary>
/// Register result. <c>Status</c> is <c>"active"</c> (account usable now,
/// <c>Auth</c> populated) or <c>"pending_email_verification"</c> (a
/// confirmation email was sent to <c>Email</c>, <c>Auth</c> is null). In the
/// pending case <c>Identity</c> still carries the account's (already computed,
/// deterministic) SpacetimeDB identity so the confirm-email poll can locate it.
/// </summary>
public sealed record RegisterResponse(string Status, AuthResponse? Auth, string? Email, string? Identity = null);

/// <summary>
/// Re-send the confirmation email. Identify the account by <c>Email</c> (the
/// post-registration screen) or <c>Username</c> (the blocked-login screen, which
/// only knows the username the user typed). Answered generically either way.
/// </summary>
public sealed record ResendConfirmationRequest(string? Email = null, string? Username = null);

public sealed record CorrectRegistrationEmailRequest(string Username, string Password, string Email);
public sealed record CorrectRegistrationEmailResponse(string Email, bool ConfirmationSent);

/// <summary>
/// Kicks off the password-reset flow. Always answered generically so the
/// endpoint can't be used to probe which addresses have accounts.
/// </summary>
public sealed record ForgotPasswordRequest(string Email);

/// <summary>
/// Polled by the client's "confirm your email" screen to detect when the
/// account has advanced. The SpacetimeDB identity must match the account's
/// binding — this prevents username enumeration via the endpoint.
/// </summary>
public sealed record RegistrationStatusRequest(string Username, string SpacetimeIdentity);

public sealed record RegistrationStatusResponse(string Status);

/// <summary>
/// Set/change the password on an existing account, or create a fresh account.
/// The existing-account path requires a current (non-revoked) <see cref="SessionToken"/>
/// for that account <em>and</em> its <see cref="CurrentPassword"/>, exactly like
/// <c>/auth/change-password</c>.
/// </summary>
public sealed record LinkRequest(
    string Username,
    string DisplayName,
    string Password,
    SessionToken? SessionToken = null,
    string? Email = null,
    string? CurrentPassword = null);

/// <summary>
/// Changes the signed-in account's password, verifying <c>CurrentPassword</c>
/// first. Distinct from <see cref="LinkRequest"/>, which resets the password on
/// the strength of the session alone — that path stays for account creation and
/// backwards compatibility, but the Settings UI uses this one.
/// </summary>
public sealed record ChangePasswordRequest(
    SessionToken SessionToken,
    string CurrentPassword,
    string NewPassword);

/// <summary>
/// Starts a self-service email change. Nothing changes until the link mailed to
/// the new address is opened, which proves the caller controls it.
/// </summary>
public sealed record ChangeEmailRequest(
    SessionToken SessionToken,
    string CurrentPassword,
    string NewEmail);

public sealed record LoginRequest(string Username, string Password);

public sealed record VerifyRequest(SessionToken SessionToken);

/// <summary>
/// Reads back the signed-in account's own details for the Settings surface.
/// Email/username live only here (not in the SpacetimeDB <c>User</c> row nor the
/// session token), so the client cannot show them without asking. Gated on the
/// session token alone — there is no path to read another account.
/// </summary>
public sealed record AccountRequest(SessionToken SessionToken);

public sealed record AccountResponse(
    string Username,
    string DisplayName,
    string Email,
    string Status,
    bool EmailConfirmed,
    string CreatedAt);

/// <summary>
/// Renews the app session. The presented SpacetimeDB token is verified
/// cryptographically (signature + lifetime) and its <c>sub</c> — the account id
/// — identifies the account; no separate identity field is needed.
/// </summary>
public sealed record RenewSessionRequest(string SpacetimeToken);

public sealed record AuthResponse(
    string Username,
    string DisplayName,
    string SpacetimeToken,
    string SpacetimeIdentity,
    SessionToken SessionToken);

public sealed record VerifyResponse(bool Valid);

public sealed record RenewSessionResponse(SessionToken SessionToken);

// ── LiveKit ──────────────────────────────────────────────────────────────────

public sealed record LivekitTokenRequest(string Room, string Identity, SessionToken SessionToken);

public sealed record LivekitTokenResponse(string Token);

// ── Uploads ──────────────────────────────────────────────────────────────────

public sealed record UploadRequestPayload(
    SessionToken SessionToken,
    string FileName,
    long FileSize,
    string MimeType,
    UploadScope? Scope = null,
    bool SupportsMultipart = false);

public sealed record UploadQuotaRequest(SessionToken SessionToken);

public sealed record SpaceStorageRequest(SessionToken SessionToken, ulong ServerId);

/// <summary><c>LimitBytes</c> 0 = unlimited; <c>UsedBytes</c> null while the inventory loads.</summary>
public sealed record SpaceStorageResponse(long? UsedBytes, long LimitBytes);

/// <summary><c>Bytes</c> includes the playback copy of a video.</summary>
public sealed record MyUpload(string StorageKey, string FileName, long Bytes, string MimeType, long ConfirmedAt);

public sealed record MyUploadsResponse(List<MyUpload> Files);

public sealed record UploadDeletePayload(SessionToken SessionToken, string StorageKey);

public sealed record UploadQuotaResponse(
    string UtcDate,
    long DailyLimitBytes,
    long DailyChargedBytes,
    long DailyReservedBytes,
    long UserStoredLimitBytes,
    long? UserStoredAndPendingBytes,
    long InstanceStoredLimitBytes);

/// <summary>
/// Where an upload is going, so the storage key can carry who may read it
/// (<see cref="Services.StorageKey"/>). <c>kind</c> is one of
/// <c>channel</c> (+<c>channelId</c>), <c>dm</c> (+<c>partner</c> username),
/// <c>avatar</c>, <c>icon</c> (+<c>serverId</c>). Absent on requests from
/// clients older than this field; those get a legacy-format key.
/// </summary>
public sealed record UploadScope(
    string Kind,
    ulong? ChannelId = null,
    string? Partner = null,
    ulong? ServerId = null,
    ulong? GroupId = null);

public sealed record UploadRequestResponse(
    string UploadId, string? UploadUrl, int ExpiresIn,
    string Mode = "single", long? PartSizeBytes = null, int? PartCount = null);

public sealed record UploadConfirmPayload(SessionToken SessionToken, string UploadId);

public sealed record UploadPartPayload(SessionToken SessionToken, string UploadId, int PartNumber);

public sealed record UploadSessionPayload(SessionToken SessionToken, string UploadId);

public sealed record UploadPartUrlResponse(string Url, int ExpiresIn);

public sealed record UploadStatusResponse(List<int> CompletedParts);

public sealed record UploadConfirmResponse(
    string StorageKey,
    string FileName,
    long FileSize,
    string MimeType);

public sealed record DownloadUrlPayload(SessionToken SessionToken, string StorageKey);

public sealed record DownloadUrlsPayload(SessionToken SessionToken, List<string> StorageKeys);

public sealed record DownloadUrlResponse(string Url, int ExpiresIn);

public sealed record DownloadUrlItem(string StorageKey, string Url, int ExpiresIn);

public sealed record DownloadUrlsResponse(List<DownloadUrlItem> Items);

// ── Discovery ────────────────────────────────────────────────────────────────

// Single-word PascalCase members so the camelCase policy yields the exact
// lowercase keys the client's discovery parser requires
// (spacetimedb / auth / livekit / database). The version triple uses
// camelCase keys (serverVersion / recommendedClient / minClient) so the
// landing page and client compatibility preflight can read them.
public sealed record WellKnownResponse(
    string Spacetimedb,
    string Auth,
    string Livekit,
    string Database,
    string ServerVersion,
    string RecommendedClient,
    string MinClient,
    int ClientProtocol,
    long UploadPartSizeBytes,
    long UploadMaxFileSizeBytes,
    long DailyUploadQuotaBytes,
    long UserStorageLimitBytes,
    long InstanceStorageLimitBytes,
    // Hosted web client (DISCOVERY_WEB_URL), or null when the instance has none.
    string? Web,
    // Base for shareable space invite links: core-api's own /invite page, which
    // renders the link-preview card. Absent on older instances.
    string Invite);
