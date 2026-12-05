using Heroicsoft.NetForge.Abstractions.Navigation;

namespace Shelfwarden.Infrastructure;

/// <summary>
/// The sidebar content: the browse views with their counts, the next few reading lists, the shelves,
/// and the administration links. Scoped to the circuit.
/// </summary>
public sealed class ShelfwardenNavigation(
    IShelfService shelfService,
    ICollectionService collectionService,
    IReadingListService readingListService,
    IUniverseService universeService,
    IStringLocalizer text,
    ILogger<ShelfwardenNavigation> logger) : IShellNavigation
{
    private const int MAX_READING_NEXT = 5;

    public string? SearchUrlFormat => "/books?q={0}";

    /// <inheritdoc />
    public string? SearchPlaceholder => text[ShelfwardenStrings.Nav.Search];

    /// <inheritdoc />
    public IReadOnlyList<ForgeNavItem>? UserMenuItems =>
    [
        new() { Title = text[ShelfwardenStrings.Nav.Ereader], Href = "/settings/opds", Icon = "bi-tablet" },
    ];

    public async Task<IReadOnlyList<ForgeNavSection>> GetSectionsAsync(CancellationToken cancellationToken = default)
    {
        IReadOnlyList<ShelfDto>? shelves = null;
        IReadOnlyList<CollectionDto>? collections = null;
        IReadOnlyList<ReadingListDto>? readingLists = null;
        IReadOnlyList<UniverseDto>? universes = null;

        try
        {
            var shelvesTask = shelfService.GetAllAsync();
            var collectionsTask = collectionService.ListAsync();
            var listsTask = readingListService.ListAsync();
            var universesTask = universeService.ListAsync();
            await Task.WhenAll(shelvesTask, collectionsTask, listsTask, universesTask);

            if (shelvesTask.Result.IsSuccess)
            {
                shelves = shelvesTask.Result.Value;
            }

            if (collectionsTask.Result.IsSuccess)
            {
                collections = collectionsTask.Result.Value;
            }

            if (listsTask.Result.IsSuccess)
            {
                readingLists = listsTask.Result.Value;
            }

            if (universesTask.Result.IsSuccess)
            {
                universes = universesTask.Result.Value;
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
        {
            throw;
        }
        catch (Exception ex)
        {
            // Anonymous browsing leaves the sidebar at the fixed links.
            logger.LogDebug(ex, "Sidebar data could not be loaded");
        }

        return BuildSections(shelves, collections, readingLists, universes);
    }

    private List<ForgeNavSection> BuildSections(
        IReadOnlyList<ShelfDto>? shelves,
        IReadOnlyList<CollectionDto>? collections,
        IReadOnlyList<ReadingListDto>? readingLists,
        IReadOnlyList<UniverseDto>? universes)
    {
        var sections = new List<ForgeNavSection>
        {
            new()
            {
                Heading = text[ShelfwardenStrings.Nav.Browse],
                Items =
                [
                    new() { Title = text[ShelfwardenStrings.Common.Home], Href = "/", Icon = "bi-house-door", MatchAll = true },
                    new() { Title = text[ShelfwardenStrings.Nav.AllBooks], Href = "/books", Icon = "bi-book" },
                    new() { Title = text[ShelfwardenStrings.Common.Shelves], Href = "/shelves", Icon = "bi-collection" },
                    new() { Title = text[ShelfwardenStrings.Common.Authors], Href = "/authors", Icon = "bi-person-lines-fill" },
                    new() { Title = text[ShelfwardenStrings.Common.Series], Href = "/series", Icon = "bi-collection-fill" },
                    new() { Title = text[ShelfwardenStrings.Nav.Universes], Href = "/universes", Icon = "bi-stars", Badge = FormatCount(universes?.Count) },
                    new() { Title = text[ShelfwardenStrings.Common.Collections], Href = "/collections", Icon = "bi-bookshelf", Badge = FormatCount(collections?.Count) },
                    new() { Title = text[ShelfwardenStrings.Nav.ReadingLists], Href = "/reading-lists", Icon = "bi-list-ol", Badge = FormatCount(readingLists?.Count) },
                ],
            },
        };

        if (readingLists is { Count: > 0 })
        {
            sections.Add(new ForgeNavSection
            {
                Heading = text[ShelfwardenStrings.Nav.ReadingNext],
                Items =
                [
                    .. readingLists.Take(MAX_READING_NEXT).Select(list => new ForgeNavItem
                    {
                        Title = list.Name,
                        Href = $"/reading-lists/{list.Id}",
                        Icon = "bi-list-ol",
                    }),
                ],
            });
        }

        if (shelves is { Count: > 0 })
        {
            sections.Add(new ForgeNavSection
            {
                Heading = text[ShelfwardenStrings.Nav.YourShelves],
                Items =
                [
                    .. shelves.Select(shelf => new ForgeNavItem
                    {
                        Title = shelf.Name,
                        Href = $"/shelves/{shelf.Id}",
                        Icon = "bi-folder2-open",
                    }),
                ],
            });
        }

        sections.Add(new ForgeNavSection
        {
            Heading = text[ShelfwardenStrings.Nav.Admin],
            Roles = WellKnownRoles.Administrator,
            Items =
            [
                new() { Title = text[ShelfwardenStrings.Common.Users], Href = "/users", Icon = "bi-people" },
                new() { Title = text[ShelfwardenStrings.Nav.Metadata], Href = "/metadata", Icon = "bi-tags" },
                new() { Title = text[ShelfwardenStrings.Nav.ExtraContent], Href = "/extra-content", Icon = "bi-folder-plus" },
                new() { Title = text[ShelfwardenStrings.Nav.Audiobooks], Href = "/audiobooks", Icon = "bi-headphones" },
                new() { Title = text[ShelfwardenStrings.Nav.Logs], Href = "/logvue", Icon = "bi-journal-text" },
                new() { Title = text[ShelfwardenStrings.Nav.Hangfire], Href = "/hangfire", Icon = "bi-speedometer2", External = true, Tooltip = text[ShelfwardenStrings.Nav.BackgroundJobs] },
            ],
        });

        return sections;
    }

    private static string? FormatCount(int? count) => count is > 0 ? count.Value.ToString("N0") : null;
}
