namespace Shelfwarden.Services;

/// <summary>
/// User-scoped highlights for ebooks. Each call uses the calling user's identity from
/// <see cref="IUserContextService"/> — passages are never shared across users.
/// </summary>
public interface IHighlightService
{
    /// <summary>Returns the calling user's highlights for a book, oldest first.</summary>
    /// <param name="bookId">Book id.</param>
    /// <param name="cancellationToken">Cancels the query.</param>
    /// <returns>That user's passages, oldest first. Unauthorized when nobody is signed in.</returns>
    Task<Result<IReadOnlyList<HighlightDto>>> ListAsync(int bookId, CancellationToken cancellationToken = default);

    /// <summary>
    /// Saves a highlight for the calling user. The text is required, and either a page number or a location is required.
    /// </summary>
    /// <param name="bookId">Book id.</param>
    /// <param name="request">The passage. A blank note or chapter is stored as <see langword="null"/>.</param>
    /// <param name="cancellationToken">Cancels the save.</param>
    /// <returns>The saved passage, or invalid, unauthorized, or not found.</returns>
    Task<Result<HighlightDto>> CreateAsync(int bookId, CreateHighlightRequest request, CancellationToken cancellationToken = default);

    /// <summary>
    /// Replaces the note on the calling user's highlight. A blank note is cleared.
    /// The text and location stay as they are.
    /// </summary>
    /// <param name="id">Highlight id.</param>
    /// <param name="request">The new note.</param>
    /// <param name="cancellationToken">Cancels the save.</param>
    /// <returns>The updated passage, or unauthorized, not found, or forbidden.</returns>
    Task<Result<HighlightDto>> UpdateAsync(int id, UpdateHighlightRequest request, CancellationToken cancellationToken = default);

    /// <summary>
    /// Deletes the calling user's highlight. A missing row is not found, and another user's row is forbidden.
    /// </summary>
    /// <param name="id">Highlight id.</param>
    /// <param name="cancellationToken">Cancels the delete.</param>
    /// <returns>Success, or unauthorized, not found, or forbidden.</returns>
    Task<Result> DeleteAsync(int id, CancellationToken cancellationToken = default);
}
