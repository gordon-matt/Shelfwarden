namespace Shelfwarden.Data.Entities;

/// <summary>
/// A passage the user highlighted. <see cref="Location"/> is an EPUB CFI range, or a character
/// offset within a PDF page. <see cref="PageNumber"/> is set for PDFs.
/// </summary>
public class Highlight : BaseEntity<int>
{
    public required string UserId { get; set; }

    public int BookId { get; set; }

    public required string Text { get; set; }

    public string? Note { get; set; }

    public int? PageNumber { get; set; }

    /// <summary>EPUB CFI range, or a character offset on a PDF page.</summary>
    public string? Location { get; set; }

    public string? Chapter { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    public virtual Book Book { get; set; } = null!;
}

public class HighlightMap : IEntityTypeConfiguration<Highlight>
{
    public void Configure(EntityTypeBuilder<Highlight> builder)
    {
        builder.ToTable("Highlights", Constants.Schemas.App);
        builder.HasKey(m => m.Id);
        builder.Property(m => m.UserId).IsRequired().HasMaxLength(450);
        builder.Property(m => m.Text).IsRequired().HasMaxLength(4000).IsUnicode(true);
        builder.Property(m => m.Note).HasMaxLength(2048).IsUnicode(true);
        builder.Property(m => m.Location).HasMaxLength(2048);
        builder.Property(m => m.Chapter).HasMaxLength(512).IsUnicode(true);

        builder.HasOne(m => m.Book)
            .WithMany(m => m.Highlights)
            .HasForeignKey(m => m.BookId)
            .OnDelete(DeleteBehavior.Cascade);

        builder.HasIndex(m => new { m.UserId, m.BookId });
    }
}
