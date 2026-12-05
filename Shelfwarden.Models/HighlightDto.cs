namespace Shelfwarden.Models;

/// <summary>
/// A highlighted passage. <paramref name="Location"/> is an EPUB CFI range, or a character offset when <paramref name="PageNumber"/> is set.
/// </summary>
/// <param name="Id">Highlight id.</param>
/// <param name="BookId">Book the passage belongs to.</param>
/// <param name="Text">The highlighted words.</param>
/// <param name="Note">Note, or <see langword="null"/>.</param>
/// <param name="PageNumber">PDF page, or <see langword="null"/> for an EPUB.</param>
/// <param name="Location">EPUB CFI range or PDF character offset.</param>
/// <param name="Chapter">Chapter title, or <see langword="null"/>.</param>
/// <param name="CreatedAt">When the passage was saved, in UTC.</param>
public record HighlightDto(
    int Id,
    int BookId,
    string Text,
    string? Note,
    int? PageNumber,
    string? Location,
    string? Chapter,
    DateTime CreatedAt);

/// <summary>
/// A passage the reader wants to save. The text is required, and either a page number or a location is required.
/// </summary>
public record CreateHighlightRequest
{
    /// <summary>The highlighted words.</summary>
    [Required]
    [StringLength(4000, MinimumLength = 1)]
    public string Text { get; init; } = string.Empty;

    /// <summary>Note. Blank is stored as <see langword="null"/>.</summary>
    [StringLength(2048)]
    public string? Note { get; init; }

    /// <summary>PDF page. Required when <see cref="Location"/> is empty.</summary>
    public int? PageNumber { get; init; }

    /// <summary>EPUB CFI range, or a character offset on a PDF page.</summary>
    [StringLength(2048)]
    public string? Location { get; init; }

    /// <summary>Chapter title. Blank is stored as <see langword="null"/>.</summary>
    [StringLength(512)]
    public string? Chapter { get; init; }
}

/// <summary>A new note for an existing highlight. Blank clears the stored note.</summary>
public record UpdateHighlightRequest
{
    /// <summary>New note. Blank clears the stored note. The passage text and location stay as they are.</summary>
    [StringLength(2048)]
    public string? Note { get; init; }
}
