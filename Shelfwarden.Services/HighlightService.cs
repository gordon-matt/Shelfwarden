namespace Shelfwarden.Services;

public class HighlightService(
    IUserContextService userContext,
    IRepository<Book> bookRepository,
    IRepository<Highlight> highlightRepository,
    ILogger<HighlightService> logger) : IHighlightService
{
    public async Task<Result<IReadOnlyList<HighlightDto>>> ListAsync(int bookId, CancellationToken cancellationToken = default)
    {
        string? userId = userContext.GetCurrentUserId();
        if (string.IsNullOrEmpty(userId))
        {
            return Result.Unauthorized();
        }

        var rows = await highlightRepository.FindAsync(new SearchOptions<Highlight>
        {
            Query = h => h.BookId == bookId && h.UserId == userId,
            OrderBy = query => query.OrderBy(h => h.CreatedAt).ThenBy(h => h.Id),
            CancellationToken = cancellationToken,
        });

        IReadOnlyList<HighlightDto> dto = rows.Select(Map).ToList();
        return Result.Success(dto);
    }

    public async Task<Result<HighlightDto>> CreateAsync(int bookId, CreateHighlightRequest request, CancellationToken cancellationToken = default)
    {
        string? userId = userContext.GetCurrentUserId();
        if (string.IsNullOrEmpty(userId))
        {
            return Result.Unauthorized();
        }

        string? text = Clean(request.Text, 4000);
        if (string.IsNullOrEmpty(text))
        {
            return Result.Invalid(new ValidationError(nameof(request.Text), "Highlight needs some text."));
        }

        if (!request.PageNumber.HasValue && string.IsNullOrWhiteSpace(request.Location))
        {
            return Result.Invalid(new ValidationError(nameof(request.Location),
                "Highlight needs either a page number or a location."));
        }

        var book = await bookRepository.FindOneAsync(new SearchOptions<Book>
        {
            Query = b => b.Id == bookId,
            CancellationToken = cancellationToken,
        });
        if (book is null)
        {
            return Result.NotFound();
        }

        var inserted = await highlightRepository.InsertAsync(new Highlight
        {
            UserId = userId,
            BookId = bookId,
            Text = text,
            Note = Clean(request.Note, 2048),
            PageNumber = request.PageNumber,
            Location = Clean(request.Location, 2048),
            Chapter = Clean(request.Chapter, 512),
            CreatedAt = DateTime.UtcNow,
        });

        logger.LogInformation("Created highlight {HighlightId} on book {BookId} for user {UserId}", inserted.Id, bookId, userId);
        return Result.Success(Map(inserted));
    }

    public async Task<Result<HighlightDto>> UpdateAsync(int id, UpdateHighlightRequest request, CancellationToken cancellationToken = default)
    {
        string? userId = userContext.GetCurrentUserId();
        if (string.IsNullOrEmpty(userId))
        {
            return Result.Unauthorized();
        }

        var highlight = await highlightRepository.FindOneAsync(new SearchOptions<Highlight>
        {
            Query = h => h.Id == id,
            CancellationToken = cancellationToken,
        });
        if (highlight is null)
        {
            return Result.NotFound();
        }

        if (highlight.UserId != userId)
        {
            return Result.Forbidden();
        }

        highlight.Note = Clean(request.Note, 2048);
        var updated = await highlightRepository.UpdateAsync(highlight);
        logger.LogInformation("Updated highlight {HighlightId} for user {UserId}", id, userId);
        return Result.Success(Map(updated));
    }

    public async Task<Result> DeleteAsync(int id, CancellationToken cancellationToken = default)
    {
        string? userId = userContext.GetCurrentUserId();
        if (string.IsNullOrEmpty(userId))
        {
            return Result.Unauthorized();
        }

        var highlight = await highlightRepository.FindOneAsync(new SearchOptions<Highlight>
        {
            Query = h => h.Id == id,
            CancellationToken = cancellationToken,
        });
        if (highlight is null)
        {
            return Result.NotFound();
        }

        if (highlight.UserId != userId)
        {
            return Result.Forbidden();
        }

        await highlightRepository.DeleteAsync(highlight);
        logger.LogInformation("Deleted highlight {HighlightId} for user {UserId}", id, userId);
        return Result.Success();
    }

    private static HighlightDto Map(Highlight h) => new(
        h.Id, h.BookId, h.Text, h.Note, h.PageNumber, h.Location, h.Chapter, h.CreatedAt);

    private static string? Clean(string? value, int max)
    {
        if (string.IsNullOrWhiteSpace(value))
        {
            return null;
        }

        string trimmed = value.Trim();
        return trimmed.Length <= max ? trimmed : trimmed[..max];
    }
}
