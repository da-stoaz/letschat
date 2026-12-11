using System.Net;
using System.Text;
using CoreApi.Configuration;
using CoreApi.Services;
using Microsoft.Extensions.Configuration;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.IdentityModel.JsonWebTokens;

namespace CoreApi.Tests;

/// <summary>
/// Admin reducer calls are signed with core-api's control-plane token once the
/// trusted issuer is pinned, so they need no user account and no module-owner
/// token after the first pin.
/// </summary>
public sealed class SpacetimeClientControlPlaneTests
{
    private const string Identity = "0xc200aaaa";

    [Fact]
    public async Task Pins_And_Signs_Admin_Calls_With_The_Control_Plane_Token_Without_An_Owner_Token()
    {
        var subjects = new List<string>();
        var client = Client(request =>
        {
            subjects.Add(SubjectOf(request));
            return new HttpResponseMessage(HttpStatusCode.OK);
        });

        Assert.False(client.IsConfigured);
        Assert.True(await client.PinTrustedIssuerAsync());
        Assert.True(client.IsConfigured);
        Assert.True(await client.SyncUserAdminAsync(Identity, true));

        Assert.Equal(
            [SpacetimeTokenService.ControlPlaneSubject, SpacetimeTokenService.ControlPlaneSubject],
            subjects);
    }

    [Fact]
    public async Task Stays_Unpinned_Without_An_Owner_Token_While_The_Module_Refuses_The_Control_Plane()
    {
        var calls = 0;
        var client = Client(_ =>
        {
            calls++;
            return new HttpResponseMessage((HttpStatusCode)530)
            {
                Content = new StringContent("instance admin permission required", Encoding.UTF8),
            };
        });

        Assert.False(await client.PinTrustedIssuerAsync());
        Assert.False(client.IsConfigured);
        // Nothing pinned and no owner token: no credential, so no call is made.
        Assert.False(await client.SyncUserAdminAsync(Identity, true));
        Assert.Equal(1, calls);
    }

    private static SpacetimeClient Client(Func<HttpRequestMessage, HttpResponseMessage> responder)
    {
        var options = ServiceOptions.FromConfiguration(new ConfigurationBuilder().Build());
        return new SpacetimeClient(
            new StubFactory(new StubHandler(responder)), options, new SpacetimeTokenService(options),
            NullLogger<SpacetimeClient>.Instance);
    }

    private static string SubjectOf(HttpRequestMessage request) =>
        new JsonWebToken(request.Headers.Authorization!.Parameter!).Subject;

    private sealed class StubHandler(Func<HttpRequestMessage, HttpResponseMessage> responder)
        : HttpMessageHandler
    {
        protected override Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken) =>
            Task.FromResult(responder(request));
    }

    private sealed class StubFactory(HttpMessageHandler handler) : IHttpClientFactory
    {
        public HttpClient CreateClient(string name) => new(handler, disposeHandler: false);
    }
}
