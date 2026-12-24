using Amazon.Runtime;
using Amazon.S3;
using Amazon.S3.Model;
using CoreApi.Configuration;

namespace CoreApi.Services;

/// <summary>
/// MinIO (S3-compatible) access. Holds two clients, mirroring the legacy
/// <c>uploads.rs</c> design:
/// <list type="bullet">
///   <item><c>_internal</c> — the Docker-network endpoint, used for the
///   server-side HEAD verification that an object actually landed.</item>
///   <item><c>_presign</c> — the public endpoint baked into the presigned
///   PUT/GET URLs the client uses directly.</item>
/// </list>
/// </summary>
public sealed class StorageService : IDisposable
{
    private readonly AmazonS3Client _internal;
    private readonly AmazonS3Client _presign;
    private readonly string _bucket;
    private readonly string _presignScheme;
    private readonly bool _internalHttp;

    public StorageService(ServiceOptions options)
    {
        _bucket = options.MinioBucket;
        _presignScheme = new Uri(options.MinioPublicEndpoint).Scheme;
        var credentials = new BasicAWSCredentials(options.MinioAccessKey, options.MinioSecretKey);

        _internal = BuildClient(credentials, options.MinioInternalEndpoint);
        _internalHttp = options.MinioInternalEndpoint.StartsWith("http://", StringComparison.OrdinalIgnoreCase);
        _presign = BuildClient(credentials, options.MinioPublicEndpoint);
    }

    private static AmazonS3Client BuildClient(AWSCredentials credentials, string endpoint) =>
        new(credentials, new AmazonS3Config
        {
            ServiceURL = endpoint,
            ForcePathStyle = true,
            AuthenticationRegion = "us-east-1",
            UseHttp = endpoint.StartsWith("http://", StringComparison.OrdinalIgnoreCase),
        });

    /// <summary>
    /// Presigned PUT URL the client uploads raw bytes to directly.
    ///
    /// <c>Content-Length</c> is part of the signature, so the object can only be
    /// exactly <paramref name="contentLength"/> bytes: a PUT of any other size
    /// fails SigV4 verification at MinIO and never lands. Without this, the size
    /// checked at <c>/uploads/request</c> was the client's claim and the URL
    /// accepted anything (BUG_ANALYSIS A5) — declare 1 byte, upload 5 GB.
    /// </summary>
    public async Task<string> PresignPutAsync(string storageKey, long contentLength, int expiresInSeconds)
    {
        var request = new GetPreSignedUrlRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            Verb = HttpVerb.PUT,
            Expires = DateTime.UtcNow.AddSeconds(expiresInSeconds),
        };
        request.Headers["Content-Length"] = contentLength.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return ForceScheme(await _presign.GetPreSignedURLAsync(request));
    }

    public async Task<string> InitiateMultipartAsync(string storageKey, string mimeType, CancellationToken ct)
    {
        var response = await _internal.InitiateMultipartUploadAsync(new InitiateMultipartUploadRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            ContentType = mimeType,
        }, ct);
        return response.UploadId;
    }

    public async Task<string> PresignPartAsync(
        string storageKey, string multipartId, int partNumber, long length, int expiresInSeconds)
    {
        var request = new GetPreSignedUrlRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            Verb = HttpVerb.PUT,
            UploadId = multipartId,
            PartNumber = partNumber,
            Expires = DateTime.UtcNow.AddSeconds(expiresInSeconds),
        };
        request.Headers["Content-Length"] = length.ToString(System.Globalization.CultureInfo.InvariantCulture);
        return ForceScheme(await _presign.GetPreSignedURLAsync(request));
    }

    public async Task<IReadOnlyList<StoredPart>> ListPartsAsync(
        string storageKey, string multipartId, CancellationToken ct)
    {
        var response = await _internal.ListPartsAsync(new ListPartsRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            UploadId = multipartId,
        }, ct);
        // A 2 GiB file with the minimum 5 MiB part size has at most 410 parts.
        if (response.IsTruncated == true)
        {
            throw new InvalidOperationException("Multipart part list was unexpectedly truncated.");
        }
        return (response.Parts ?? [])
            .Select(part => new StoredPart(part.PartNumber ?? 0, part.Size ?? 0, part.ETag ?? ""))
            .OrderBy(part => part.Number)
            .ToArray();
    }

    public Task CompleteMultipartAsync(
        string storageKey, string multipartId, IReadOnlyList<StoredPart> parts, CancellationToken ct) =>
        _internal.CompleteMultipartUploadAsync(new CompleteMultipartUploadRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            UploadId = multipartId,
            PartETags = parts.Select(part => new PartETag(part.Number, part.ETag)).ToList(),
        }, ct);

    public async Task AbortMultipartAsync(string storageKey, string multipartId, CancellationToken ct)
    {
        try
        {
            await _internal.AbortMultipartUploadAsync(_bucket, storageKey, multipartId, ct);
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            // Already completed or aborted; retrying cleanup must stay safe.
        }
    }

    /// <summary>
    /// Short-lived presigned GET URL for displaying/downloading a file.
    ///
    /// <para>
    /// The stored Content-Type is whatever the uploader sent with the PUT, so it
    /// is never served as-is (BUG_ANALYSIS A15): an HTML file named
    /// <c>invoice.pdf</c> must not run as a page on the files domain. Extensions
    /// the client renders inline get their canonical type; everything else is
    /// forced to download. <c>&lt;img&gt;</c> and <c>&lt;video&gt;</c> ignore the
    /// disposition, so previews keep working either way.
    /// </para>
    /// </summary>
    public async Task<string> PresignGetAsync(string storageKey, int expiresInSeconds)
    {
        var request = new GetPreSignedUrlRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            Verb = HttpVerb.GET,
            Expires = DateTime.UtcNow.AddSeconds(expiresInSeconds),
        };
        if (storageKey.StartsWith("derived/hls/", StringComparison.Ordinal))
        {
            request.ResponseHeaderOverrides.ContentType = "video/mp2t";
        }
        else if (InlineContentType(storageKey) is { } contentType)
        {
            request.ResponseHeaderOverrides.ContentType = contentType;
        }
        else
        {
            request.ResponseHeaderOverrides.ContentDisposition = "attachment";
        }
        return ForceScheme(await _presign.GetPreSignedURLAsync(request));
    }

    /// <summary>
    /// Extensions served inline, with the type they are served as. The PDF
    /// preview (an iframe, the one view a download disposition breaks) keys off
    /// the same <c>.pdf</c> extension in the client, never the declared MIME type.
    /// </summary>
    private static readonly (string Extension, string ContentType)[] InlineTypes =
    [
        ("jpg", "image/jpeg"), ("jpeg", "image/jpeg"), ("png", "image/png"), ("gif", "image/gif"),
        ("webp", "image/webp"), ("avif", "image/avif"), ("bmp", "image/bmp"),
        ("mp4", "video/mp4"), ("m4v", "video/mp4"), ("mov", "video/quicktime"), ("webm", "video/webm"),
        ("mkv", "video/x-matroska"), ("ogv", "video/ogg"),
        ("mp3", "audio/mpeg"), ("m4a", "audio/mp4"), ("wav", "audio/wav"), ("flac", "audio/flac"),
        ("ogg", "audio/ogg"), ("oga", "audio/ogg"), ("opus", "audio/ogg"),
        ("pdf", "application/pdf"),
    ];

    /// <summary>Canonical type for a key whose extension is safe to render inline, else <c>null</c>.</summary>
    internal static string? InlineContentType(string storageKey)
    {
        var extension = Path.GetExtension(storageKey).TrimStart('.').ToLowerInvariant();
        return InlineTypes.FirstOrDefault(entry => entry.Extension == extension).ContentType;
    }

    /// <summary>
    /// Extension for an upload whose file name has none, from its declared type,
    /// so an extensionless PDF still previews. Safe to take from the client: the
    /// download is served as the canonical type whatever the bytes are.
    /// </summary>
    internal static string? InlineExtension(string mimeType) =>
        InlineTypes.FirstOrDefault(entry => entry.ContentType == mimeType).Extension;

    /// <summary>Presigned GET on the internal endpoint, for server-side readers such as ffmpeg.</summary>
    public string PresignInternalGet(string storageKey, int expiresInSeconds) =>
        _internal.GetPreSignedURL(new GetPreSignedUrlRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            Verb = HttpVerb.GET,
            Expires = DateTime.UtcNow.AddSeconds(expiresInSeconds),
            Protocol = _internalHttp ? Protocol.HTTP : Protocol.HTTPS,
        });

    /// <summary>
    /// Address of the NAS MinIO keeps its files on, or <c>null</c> for the server's
    /// own disk. docker-compose.prod.nas.yml writes it as a tag on the bucket.
    /// </summary>
    public async Task<string?> GetNasHostAsync(CancellationToken ct)
    {
        try
        {
            var response = await _internal.GetBucketTaggingAsync(
                new GetBucketTaggingRequest { BucketName = _bucket }, ct);
            return response.TagSet?.FirstOrDefault(tag => tag.Key == "nas")?.Value;
        }
        catch (AmazonS3Exception ex) when (ex.ErrorCode == "NoSuchTagSet")
        {
            return null;
        }
    }

    public async Task PutObjectAsync(string storageKey, byte[] body, string contentType, CancellationToken ct)
    {
        using var stream = new MemoryStream(body);
        await _internal.PutObjectAsync(new PutObjectRequest
        {
            BucketName = _bucket,
            Key = storageKey,
            InputStream = stream,
            ContentType = contentType,
        }, ct);
    }

    /// <summary>
    /// HEAD-checks an object via the internal endpoint and returns its real size,
    /// or <c>null</c> when it does not exist. The size is what the quota and the
    /// per-file limit are enforced against — the number the client declared at
    /// <c>/uploads/request</c> is only a hint.
    /// </summary>
    public async Task<long?> GetObjectSizeAsync(string storageKey)
    {
        try
        {
            var metadata = await _internal.GetObjectMetadataAsync(_bucket, storageKey);
            return metadata.ContentLength;
        }
        catch (AmazonS3Exception ex) when (ex.StatusCode == System.Net.HttpStatusCode.NotFound)
        {
            return null;
        }
    }

    /// <summary>Removes an object that failed confirmation, so a rejected upload does not linger.</summary>
    public Task DeleteObjectAsync(string storageKey) =>
        _internal.DeleteObjectAsync(_bucket, storageKey);

    public async Task PutVideoSegmentAsync(string storageKey, string path, CancellationToken ct)
    {
        await using var stream = File.OpenRead(path);
        await _internal.PutObjectAsync(new PutObjectRequest
        {
            BucketName = _bucket, Key = storageKey, InputStream = stream, ContentType = "video/mp2t",
        }, ct);
    }

    public async Task DeleteVideoPlaybackAsync(string originalKey, CancellationToken ct)
    {
        // Always start at the first page: deleting changes the listing.
        while (true)
        {
            var page = await _internal.ListObjectsV2Async(new ListObjectsV2Request
            {
                BucketName = _bucket, Prefix = VideoPlayback.Prefix(originalKey), MaxKeys = 500,
            }, ct);
            var objects = page.S3Objects ?? [];
            if (objects.Count == 0) return;
            var deleted = await _internal.DeleteObjectsAsync(new DeleteObjectsRequest
            {
                BucketName = _bucket,
                Objects = objects.Select(item => new KeyVersion { Key = item.Key }).ToList(),
            }, ct);
            if (deleted.DeleteErrors?.Count > 0)
                throw new IOException("Could not delete all video playback segments.");
        }
    }

    /// <summary>One bounded page used to adopt objects created before lifecycle tracking existed.</summary>
    public async Task<StorageObjectPage> ListObjectsPageAsync(
        string? continuationToken, CancellationToken ct)
    {
        var response = await _internal.ListObjectsV2Async(new ListObjectsV2Request
        {
            BucketName = _bucket,
            Prefix = "uploads/",
            ContinuationToken = continuationToken,
        }, ct);
        var objects = (response.S3Objects ?? [])
            .Select(item => new StoredObject(
                item.Key,
                item.Size ?? 0,
                item.LastModified ?? DateTime.UtcNow))
            .ToList();
        return new StorageObjectPage(objects, response.NextContinuationToken);
    }

    /// <summary>
    /// Rewrites the presigned URL's scheme to match the configured public
    /// endpoint. The SigV4 signature covers host, path, query and headers —
    /// not the scheme — so this swap is safe and keeps the URL valid. It is
    /// needed because the AWS SDK v4 endpoint resolver emits https even when
    /// the service URL is plain http (the dev MinIO case).
    /// </summary>
    private string ForceScheme(string url)
    {
        var builder = new UriBuilder(url) { Scheme = _presignScheme };
        if (builder.Uri.IsDefaultPort)
        {
            builder.Port = -1;
        }

        return builder.Uri.AbsoluteUri;
    }

    public void Dispose()
    {
        _internal.Dispose();
        _presign.Dispose();
    }
}

public sealed record StoredObject(string StorageKey, long Size, DateTime LastModifiedUtc);
public sealed record StorageObjectPage(IReadOnlyList<StoredObject> Objects, string? NextContinuationToken);
public sealed record StoredPart(int Number, long Size, string ETag);
