using System.Security.Cryptography;
using System.Text;
using CoreApi.Configuration;
using Microsoft.IdentityModel.JsonWebTokens;
using Microsoft.IdentityModel.Tokens;

namespace CoreApi.Services;

/// <summary>
/// core-api as the OIDC issuer for SpacetimeDB. Owns the signing keypair, mints
/// the RS256 JWT the client presents to SpacetimeDB, and — crucially — computes
/// the SpacetimeDB <c>Identity</c> that JWT will resolve to, entirely
/// server-side.
///
/// <para>
/// The identity is a deterministic hash of <c>iss</c> + <c>sub</c>, so it is
/// wipe-proof: the same account (<c>sub = user.Id</c>) always maps to the same
/// identity regardless of how many times SpacetimeDB's data is reset. See the
/// identity-authority-inversion plan and https://spacetimedb.com/blog/who-are-you.
/// </para>
///
/// <para>
/// Trust is discovery-driven: SpacetimeDB reads the token's <c>iss</c>, fetches
/// <c>{iss}/.well-known/openid-configuration</c> → the JWKS → the public key, and
/// verifies the signature. So <see cref="Issuer"/> must be byte-identical between
/// the minted token and the URL SpacetimeDB fetches, and reachable
/// server-to-server from the SpacetimeDB process.
/// </para>
/// </summary>
public sealed class SpacetimeTokenService
{
    // A SpacetimeDB access token long enough to outlive many 1h session tokens,
    // so the app can renew its session (via RenewSession, which re-verifies this
    // token) without a full re-login. On expiry the user signs in again and a
    // fresh one is minted — the identity is unchanged, so nothing is lost.
    private static readonly TimeSpan TokenLifetime = TimeSpan.FromDays(30);

    private readonly RSA _rsa;
    private readonly RsaSecurityKey _key;
    private readonly SigningCredentials _credentials;
    private readonly JsonWebTokenHandler _handler = new();

    /// <summary>
    /// The subject of core-api's own service token. The module treats the
    /// identity <c>(pinned issuer, this subject)</c> as an instance admin, so
    /// core-api's admin calls need no user account. Must match
    /// <c>CONTROL_PLANE_SUBJECT</c> in <c>server/src/helpers.rs</c>; account
    /// subjects are GUIDs and can never collide with it.
    /// </summary>
    public const string ControlPlaneSubject = "letschat:control-plane";

    public string Issuer { get; }
    public string Audience { get; }

    public SpacetimeTokenService(ServiceOptions options)
    {
        Issuer = options.SpacetimeOidcIssuer;
        Audience = options.SpacetimeModuleName;

        _rsa = RSA.Create(2048);
        if (!string.IsNullOrWhiteSpace(options.SpacetimeOidcPrivateKey))
        {
            _rsa.ImportFromPem(ReadPrivateKeyPem(options.SpacetimeOidcPrivateKey));
        }
        else if (options.SpacetimeOidcKeyFile is { } keyFile)
        {
            _rsa.ImportFromPem(LoadOrCreateKeyFile(keyFile, _rsa));
        }
        // else: dev — a freshly generated in-memory key. Identities are unaffected
        // (they hash iss+sub only, never the key), and JWKS is fetched live so
        // SpacetimeDB verifies against this process's public key.
        //
        // The trade-off, and why prod must set a key: tokens minted by a previous
        // process no longer verify after a restart, so clients holding a stored
        // SpacetimeDB token have to sign in again. Harmless in dev; in prod it
        // would log everyone out on every deploy (and break outright across
        // multiple instances), which is what FindInsecureDefaults enforces.

        _key = new RsaSecurityKey(_rsa);
        _key.KeyId = Base64UrlEncoder.Encode(_key.ComputeJwkThumbprint());
        _credentials = new SigningCredentials(_key, SecurityAlgorithms.RsaSha256);
    }

    /// <summary>
    /// Reads the persisted signing key, or — on the very first start — persists
    /// the freshly generated <paramref name="generated"/> key there. Written
    /// owner-only and via a temp file + rename, so a crash mid-write can never
    /// leave a truncated key that would fail every later start.
    /// </summary>
    internal static string LoadOrCreateKeyFile(string path, RSA generated)
    {
        if (File.Exists(path))
        {
            return File.ReadAllText(path);
        }

        var pem = generated.ExportPkcs8PrivateKeyPem();
        Directory.CreateDirectory(Path.GetDirectoryName(Path.GetFullPath(path))!);
        var temp = path + ".tmp";
        var fileOptions = new FileStreamOptions { Mode = FileMode.Create, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows())
        {
            fileOptions.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        }
        using (var writer = new StreamWriter(new FileStream(temp, fileOptions)))
        {
            writer.Write(pem);
        }
        File.Move(temp, path, overwrite: false);
        return pem;
    }

    /// <summary>
    /// Resolves the configured signing key to PEM text, accepting the three forms
    /// an operator might reasonably supply:
    /// <list type="bullet">
    ///   <item>an inline PEM (recognised by its <c>BEGIN</c> header),</item>
    ///   <item><b>base64 of a PEM</b> — the documented production form, because a
    ///     PEM is multi-line and <c>.env</c> values are not,</item>
    ///   <item>a path to a PEM file, for secret managers that mount files.</item>
    /// </list>
    /// </summary>
    private static string ReadPrivateKeyPem(string configured)
    {
        var value = configured.Trim();

        if (value.Contains("BEGIN", StringComparison.Ordinal))
        {
            return value;
        }

        // A path wins over base64 — a filename can't decode to a valid PEM, and
        // this way a mis-typed path fails loudly instead of as "bad base64".
        if (File.Exists(value))
        {
            return File.ReadAllText(value);
        }

        try
        {
            var decoded = Encoding.UTF8.GetString(Convert.FromBase64String(value));
            if (decoded.Contains("BEGIN", StringComparison.Ordinal))
            {
                return decoded;
            }
        }
        catch (FormatException)
        {
            // Not base64 — fall through to the shared error below.
        }

        throw new InvalidOperationException(
            "SPACETIME_OIDC_PRIVATE_KEY is set but is neither a PEM, a base64-encoded PEM, "
            + "nor a path to an existing PEM file. Generate one with: "
            + "openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 | base64 | tr -d '\\n' "
            + "— or leave it unset and let core-api generate and keep one (SPACETIME_OIDC_KEY_FILE).");
    }

    /// <summary>
    /// Mints the RS256 JWT the client hands to SpacetimeDB.
    /// <paramref name="generation"/> is the account's <c>TokenGeneration</c>;
    /// the module compares it against the floor it holds for the account and
    /// refuses anything older, which is how a password reset ends a stolen
    /// chat session. Callers that only read (never act as the account) may
    /// leave it at 0.
    /// </summary>
    public string Mint(string subject, long generation = 0, TimeSpan? lifetime = null)
    {
        var now = DateTime.UtcNow;
        return _handler.CreateToken(new SecurityTokenDescriptor
        {
            Issuer = Issuer,
            Audience = Audience,
            IssuedAt = now,
            NotBefore = now,
            Expires = now.Add(lifetime ?? TokenLifetime),
            SigningCredentials = _credentials,
            Claims = new Dictionary<string, object>
            {
                ["sub"] = subject,
                [TokenService.GenerationClaim] = generation,
            },
        });
    }

    /// <summary>
    /// Verifies a SpacetimeDB token this service minted (signature + lifetime +
    /// issuer) and returns its <c>sub</c> — the account's <c>user.Id</c>. Returns
    /// <c>null</c> for anything missing, malformed, expired or foreign-signed.
    /// A real cryptographic check: no database lookup involved.
    /// </summary>
    public async Task<string?> ValidateAndGetSubjectAsync(string? token)
    {
        if (string.IsNullOrWhiteSpace(token)) return null;

        var result = await _handler.ValidateTokenAsync(token, new TokenValidationParameters
        {
            ValidateIssuer = true,
            ValidIssuer = Issuer,
            ValidateAudience = false,
            ValidateLifetime = true,
            ValidateIssuerSigningKey = true,
            IssuerSigningKey = _key,
            ClockSkew = TimeSpan.FromSeconds(30),
        });

        if (!result.IsValid) return null;
        return result.Claims.TryGetValue("sub", out var sub) ? sub?.ToString() : null;
    }

    /// <summary>
    /// Reads the <c>gen</c> claim from a SpacetimeDB token. Absent or
    /// unparseable counts as generation 0 — the value every account starts at,
    /// so a token minted before this claim existed still passes for an account
    /// that has never had a credential change.
    /// </summary>
    public static long ReadGeneration(string? token)
    {
        if (string.IsNullOrWhiteSpace(token))
        {
            return 0;
        }

        try
        {
            var claim = new JsonWebToken(token).GetClaim(TokenService.GenerationClaim);
            return long.TryParse(claim?.Value, out var generation) ? generation : 0;
        }
        catch (ArgumentException)
        {
            return 0;
        }
    }

    /// <summary>
    /// Computes the SpacetimeDB identity (lower-case hex) an <c>(iss, sub)</c>
    /// pair resolves to. Ported from SpacetimeDB 2.5's derivation:
    /// <code>
    /// idHash   = blake3(iss + "|" + sub)[..26]
    /// checksum = blake3([0xC2, 0x00] ++ idHash)[..4]
    /// identity = [0xC2, 0x00] ++ checksum ++ idHash   // 32 bytes
    /// </code>
    /// </summary>
    public string ComputeIdentityHex(string subject)
    {
        var input = Encoding.UTF8.GetBytes($"{Issuer}|{subject}");
        var idHash = Blake3.Hasher.Hash(input).AsSpan()[..26].ToArray();

        var checksumInput = new byte[2 + 26];
        checksumInput[0] = 0xC2;
        checksumInput[1] = 0x00;
        idHash.CopyTo(checksumInput, 2);
        var checksum = Blake3.Hasher.Hash(checksumInput).AsSpan()[..4].ToArray();

        var identity = new byte[32];
        identity[0] = 0xC2;
        identity[1] = 0x00;
        checksum.CopyTo(identity, 2);
        idHash.CopyTo(identity, 6);
        return Convert.ToHexStringLower(identity);
    }

    /// <summary>The OIDC discovery document SpacetimeDB fetches to learn the JWKS URL.</summary>
    public object OpenIdConfiguration() => new
    {
        issuer = Issuer,
        jwks_uri = $"{Issuer.TrimEnd('/')}/.well-known/jwks.json",
        response_types_supported = new[] { "id_token" },
        subject_types_supported = new[] { "public" },
        id_token_signing_alg_values_supported = new[] { "RS256" },
    };

    /// <summary>The public half of the signing key as a JWK set.</summary>
    public object Jwks()
    {
        var p = _rsa.ExportParameters(false);
        return new
        {
            keys = new[]
            {
                new
                {
                    kty = "RSA",
                    use = "sig",
                    alg = "RS256",
                    kid = _key.KeyId,
                    n = Base64UrlEncoder.Encode(p.Modulus),
                    e = Base64UrlEncoder.Encode(p.Exponent),
                },
            },
        };
    }
}
