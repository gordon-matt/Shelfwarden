using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging.Abstractions;
using Moq;
using Shelfwarden.Models;
using Shelfwarden.Services;
using Shelfwarden.Tests.Infrastructure;

namespace Shelfwarden.Tests;

public class HighlightServiceTests : IClassFixture<TestDbFixture>
{
    private readonly TestDbFixture fixture;

    public HighlightServiceTests(TestDbFixture fixture)
    {
        this.fixture = fixture;
    }

    [Fact]
    public async Task Create_without_text_is_invalid()
    {
        using var scope = fixture.CreateScope();
        var service = BuildService(scope, "highlight-user");
        int bookId = await SeedBookAsync(scope);

        var result = await service.CreateAsync(bookId, new CreateHighlightRequest
        {
            Text = "   ",
            Location = "epubcfi(/6/4!/4/2)",
        });

        Assert.Equal(ResultStatus.Invalid, result.Status);
    }

    [Fact]
    public async Task Create_without_a_place_is_invalid()
    {
        using var scope = fixture.CreateScope();
        var service = BuildService(scope, "highlight-user");
        int bookId = await SeedBookAsync(scope);

        var result = await service.CreateAsync(bookId, new CreateHighlightRequest
        {
            Text = "A sentence worth keeping.",
        });

        Assert.Equal(ResultStatus.Invalid, result.Status);
    }

    [Fact]
    public async Task List_returns_only_the_callers_passages_oldest_first()
    {
        using var scope = fixture.CreateScope();
        var owner = BuildService(scope, "highlight-owner");
        var other = BuildService(scope, "highlight-other");
        int bookId = await SeedBookAsync(scope);

        int first = (await owner.CreateAsync(bookId, new CreateHighlightRequest
        {
            Text = "First passage",
            Location = "epubcfi(/6/2)",
            Chapter = "One",
        })).Value.Id;
        await Task.Delay(5);
        int second = (await owner.CreateAsync(bookId, new CreateHighlightRequest
        {
            Text = "Second passage",
            PageNumber = 4,
            Location = "120",
        })).Value.Id;
        await other.CreateAsync(bookId, new CreateHighlightRequest
        {
            Text = "Someone else's passage",
            Location = "epubcfi(/6/8)",
        });

        var listed = (await owner.ListAsync(bookId)).Value;

        Assert.Equal([first, second], listed.Select(h => h.Id));
        Assert.Equal("One", listed[0].Chapter);
        Assert.Equal(4, listed[1].PageNumber);
    }

    [Fact]
    public async Task Update_replaces_the_note_and_leaves_the_passage()
    {
        using var scope = fixture.CreateScope();
        var service = BuildService(scope, "highlight-user");
        int bookId = await SeedBookAsync(scope);
        var created = (await service.CreateAsync(bookId, new CreateHighlightRequest
        {
            Text = "Keep this sentence.",
            Location = "epubcfi(/6/4)",
            Note = "old",
        })).Value;

        var updated = (await service.UpdateAsync(created.Id, new UpdateHighlightRequest { Note = "  new note  " })).Value;

        Assert.Equal("Keep this sentence.", updated.Text);
        Assert.Equal("new note", updated.Note);
        Assert.Equal("epubcfi(/6/4)", updated.Location);
    }

    [Fact]
    public async Task Delete_of_another_users_passage_is_forbidden()
    {
        using var scope = fixture.CreateScope();
        var owner = BuildService(scope, "highlight-owner-2");
        var other = BuildService(scope, "highlight-other-2");
        int bookId = await SeedBookAsync(scope);
        int id = (await owner.CreateAsync(bookId, new CreateHighlightRequest
        {
            Text = "Mine",
            Location = "epubcfi(/6/4)",
        })).Value.Id;

        var result = await other.DeleteAsync(id);

        Assert.Equal(ResultStatus.Forbidden, result.Status);
        Assert.Single((await owner.ListAsync(bookId)).Value);
    }

    private static HighlightService BuildService(IServiceScope scope, string userId)
    {
        var userContext = new Mock<IUserContextService>();
        userContext.Setup(x => x.GetCurrentUserId()).Returns(userId);
        var sp = scope.ServiceProvider;
        return new HighlightService(
            userContext.Object,
            sp.GetRequiredService<IRepository<Book>>(),
            sp.GetRequiredService<IRepository<Highlight>>(),
            NullLogger<HighlightService>.Instance);
    }

    private static async Task<int> SeedBookAsync(IServiceScope scope)
    {
        var shelves = scope.ServiceProvider.GetRequiredService<IRepository<Shelf>>();
        var shelf = await shelves.InsertAsync(new Shelf { Name = $"Shelf {Guid.NewGuid():N}" });
        var books = scope.ServiceProvider.GetRequiredService<IRepository<Book>>();
        var book = await books.InsertAsync(new Book
        {
            ShelfId = shelf.Id,
            Title = "Highlighted",
            FilePath = $@"C:\Books\{Guid.NewGuid():N}.epub",
            FileFormat = EbookFormat.Epub,
        });
        return book.Id;
    }
}
