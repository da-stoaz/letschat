using System.Net;
using System.Text.Json;
using System.Text.RegularExpressions;
using CoreApi.Data;
using CoreApi.Endpoints;
using CoreApi.Services;
using Microsoft.AspNetCore.Identity;
using Microsoft.AspNetCore.Mvc.Testing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;

namespace CoreApi.Tests.IntegrationTests;

/// <summary>
/// <c>/auth/change-email</c> + <c>/auth/confirm-email-change</c>: a signed-in
/// account moves to a new address only once a link mailed there is opened.
/// </summary>
public sealed class EmailChangeTests : IDisposable
{
    private const string Password = "supersecret-test-1";
    private readonly LetsChatWebApplicationFactory root = new();
    private readonly WebApplicationFactory<Program> factory;
    private readonly Sender sender = new();
    private readonly HttpClient client;

    public EmailChangeTests()
    {
        factory = root.WithWebHostBuilder(builder => builder.ConfigureServices(services =>
        {
            services.RemoveAll<IEmailSender>();
            services.AddSingleton<IEmailSender>(sender);
            services.AddSingleton<TimeProvider>(sender.Clock);
        }));
        client = factory.CreateClient();
    }

    public void Dispose()
    {
        client.Dispose();
        factory.Dispose();
        root.Dispose();
    }

    private sealed class Sender : IEmailSender
    {
        public List<(string To, string Body)> Sent { get; } = [];
        public TestClock Clock { get; } = new();
        public bool Fail { get; set; }
        public Task SendAsync(string toAddress, string subject, string htmlBody, CancellationToken ct = default)
        {
            if (Fail) throw new EmailDeliveryException("SMTP unavailable");
            Sent.Add((toAddress, htmlBody));
            return Task.CompletedTask;
        }
    }

    private async Task<JsonElement> Register(string username)
    {
        var response = await LetsChatWebApplicationFactory.PostJsonAsync(client, "/auth/register",
            new { username, displayName = username, password = Password, email = $"{username}@test.local" });
        Assert.Equal(HttpStatusCode.OK, response.StatusCode);
        using var doc = JsonDocument.Parse(await response.Content.ReadAsStringAsync());
        sender.Sent.Clear();
        return doc.RootElement.GetProperty("auth").GetProperty("sessionToken").Clone();
    }

    private Task<HttpResponseMessage> Change(JsonElement sessionToken, string newEmail, string currentPassword = Password) =>
        LetsChatWebApplicationFactory.PostJsonAsync(client, "/auth/change-email",
            new { sessionToken, currentPassword, newEmail });

    private async Task<ApplicationUser> Load(string username)
    {
        using var scope = factory.Services.CreateScope();
        return (await scope.ServiceProvider.GetRequiredService<UserManager<ApplicationUser>>().FindByNameAsync(username))!;
    }

    /// <summary>The confirm link from the last mail, as a path the test client can open.</summary>
    private string LastLink()
    {
        var href = Regex.Match(sender.Sent[^1].Body, "href=\"([^\"]*confirm-email-change[^\"]*)\"").Groups[1].Value;
        return new Uri(WebUtility.HtmlDecode(href)).PathAndQuery;
    }

    [Fact]
    public async Task Address_Changes_Only_After_The_New_Address_Confirms()
    {
        var session = await Register("ottilie");

        Assert.Equal(HttpStatusCode.NoContent, (await Change(session, "Ottilie@New.test")).StatusCode);
        Assert.Equal("ottilie@new.test", Assert.Single(sender.Sent).To);
        Assert.Equal("ottilie@test.local", (await Load("ottilie")).Email);

        var page = await client.GetAsync(LastLink());
        Assert.Contains("is now ottilie@new.test", await page.Content.ReadAsStringAsync());
        var user = await Load("ottilie");
        Assert.Equal("ottilie@new.test", user.Email);
        Assert.True(user.EmailConfirmed);
        Assert.Equal("ottilie@test.local", sender.Sent[^1].To);

        // Still signed in: an email change is not a credential change.
        var account = await LetsChatWebApplicationFactory.PostJsonAsync(client, "/auth/account", new { sessionToken = session });
        Assert.Equal(HttpStatusCode.OK, account.StatusCode);

        // Opening the link again reports the result instead of an error.
        Assert.Contains("is ottilie@new.test", await (await client.GetAsync(LastLinkTo("ottilie@new.test"))).Content.ReadAsStringAsync());
    }

    private string LastLinkTo(string address) =>
        new Uri(WebUtility.HtmlDecode(Regex.Match(sender.Sent.Last(m => m.To == address).Body,
            "href=\"([^\"]*confirm-email-change[^\"]*)\"").Groups[1].Value)).PathAndQuery;

    [Fact]
    public async Task Wrong_Password_Sends_Nothing()
    {
        var session = await Register("perpetua");
        Assert.Equal(HttpStatusCode.BadRequest, (await Change(session, "perpetua@new.test", "wrong-password")).StatusCode);
        Assert.Empty(sender.Sent);
        Assert.Equal("perpetua@test.local", (await Load("perpetua")).Email);
    }

    [Fact]
    public async Task Requires_A_Session()
    {
        var response = await LetsChatWebApplicationFactory.PostJsonAsync(client, "/auth/change-email",
            new { sessionToken = (object?)null, currentPassword = Password, newEmail = "nobody@new.test" });
        Assert.Equal(HttpStatusCode.Unauthorized, response.StatusCode);
        Assert.Empty(sender.Sent);
    }

    [Theory]
    [InlineData("taken@test.local", HttpStatusCode.Conflict)]
    [InlineData("quentin@test.local", HttpStatusCode.BadRequest)]
    [InlineData("not-an-address", HttpStatusCode.BadRequest)]
    public async Task Rejects_Taken_Same_Or_Invalid_Addresses(string newEmail, HttpStatusCode expected)
    {
        await Register("taken");
        var session = await Register("quentin");
        Assert.Equal(expected, (await Change(session, newEmail)).StatusCode);
        Assert.Empty(sender.Sent);
    }

    [Fact]
    public async Task A_Link_Cannot_Be_Pointed_At_Another_Address()
    {
        var session = await Register("rosalind");
        await Change(session, "rosalind@new.test");
        var tampered = LastLink().Replace(Uri.EscapeDataString("rosalind@new.test"), Uri.EscapeDataString("attacker@evil.test"));

        Assert.Contains("Link expired", await (await client.GetAsync(tampered)).Content.ReadAsStringAsync());
        Assert.Equal("rosalind@test.local", (await Load("rosalind")).Email);
    }

    [Fact]
    public async Task An_Address_Taken_Before_Confirmation_Is_Not_Applied()
    {
        var session = await Register("sebastian");
        await Change(session, "contested@new.test");
        var link = LastLink();

        using (var scope = factory.Services.CreateScope())
        {
            var users = scope.ServiceProvider.GetRequiredService<UserManager<ApplicationUser>>();
            var other = new ApplicationUser { UserName = "squatter", DisplayName = "squatter", Email = "contested@new.test", Status = AccountStatus.Active };
            AuthEndpoints.AssignDerivedIdentity(other, scope.ServiceProvider.GetRequiredService<SpacetimeTokenService>());
            Assert.True((await users.CreateAsync(other, Password)).Succeeded);
        }

        Assert.Contains("Address unavailable", await (await client.GetAsync(link)).Content.ReadAsStringAsync());
        Assert.Equal("sebastian@test.local", (await Load("sebastian")).Email);
    }

    [Fact]
    public async Task Failed_Delivery_Is_Reported_And_Changes_Nothing()
    {
        var session = await Register("theodora");
        sender.Fail = true;
        Assert.Equal(HttpStatusCode.ServiceUnavailable, (await Change(session, "theodora@new.test")).StatusCode);
        Assert.Equal("theodora@test.local", (await Load("theodora")).Email);
    }
}
