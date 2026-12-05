using System.Globalization;
using Microsoft.AspNetCore.Components.Web;

namespace Shelfwarden.Components.Pages;

public partial class Reader : ComponentBase
{
    private readonly List<BookmarkDto> bookmarks = [];
    private readonly List<HighlightDto> highlights = [];
    private readonly List<TocEntry> toc = [];
    private BookDto? book;
    private bool jsMounted;
    private string noteDraft = string.Empty;
    private string noteQuote = string.Empty;
    private bool noteSaving;
    private NoteTarget noteKind;
    private int? noteId;

    /// <summary>Tracks which <see cref="Id"/> we last loaded — client navigation between <c>/read/1</c> and <c>/read/2</c> reuses this component.</summary>
    private int lastHandledBookId = -1;

    private string? appliedStartAt;
    private int? appliedStartPage;
    private DateTime? lastSavedAt;
    private string? lastSavedCfi;
    private string? loadError;
    private int pdfCurrentPage = 1;
    private int pdfPageCount;
    private double? progressPercent;
    private DotNetObjectReference<Reader>? selfRef;
    private bool panelOpen;
    private ReaderTab panelTab = ReaderTab.Contents;
    private bool showSettings;
    private bool showMoreSettings;
    private string? currentChapter;
    private string? currentHref;
    private int visibleBookmarkId;
    private string pageTheme = "light";
    private double typeSize = 100;
    private int marginPx = 20;
    private double lineHeight = 1.55;
    private int pageFill = 94;
    private bool twoPages = true;
    private bool scrollMode;
    private bool justify;
    private bool hyphenate;

    [Parameter] public int Id { get; set; }

    [SupplyParameterFromQuery(Name = "at")]
    public string? StartAt { get; set; }

    [SupplyParameterFromQuery(Name = "page")]
    public int? StartPage { get; set; }

    private string PanelTitle => panelTab switch
    {
        ReaderTab.Bookmarks => L[ShelfwardenStrings.Common.Bookmarks],
        ReaderTab.Passages => L[ShelfwardenStrings.Reader.Passages],
        _ => L[ShelfwardenStrings.Reader.Contents],
    };

    private int ExportCount => panelTab == ReaderTab.Bookmarks ? bookmarks.Count : highlights.Count;

    private string? activeTocHref => ActiveTocHref();

    public async ValueTask DisposeAsync() => await TearDownReaderInteropAsync();

    /// <summary>
    /// Called from JS via <see cref="DotNetObjectReference"/> whenever the rendered location
    /// changes (debounced on the JS side). We persist progress immediately so the user can
    /// resume from any device.
    /// </summary>
    [JSInvokable]
    public async Task OnProgress(double percentage, int? page, string? cfi)
    {
        bool uiNeedsUpdate =
            !progressPercent.HasValue
            || Math.Abs(progressPercent.Value - percentage) >= 0.5
            || !string.Equals(lastSavedCfi, cfi, StringComparison.Ordinal)
            || (page.HasValue && pdfCurrentPage != page.Value);

        progressPercent = percentage;
        lastSavedCfi = cfi;
        if (page.HasValue)
        {
            pdfCurrentPage = page.Value;
        }

        var result = await BookService.SaveProgressAsync(Id, new SaveProgressRequest
        {
            Percentage = Math.Clamp(percentage, 0, 100),
            PageNumber = page,
            Location = cfi,
        });
        if (result.IsSuccess)
        {
            lastSavedAt = result.Value.LastReadAt;
        }

        if (uiNeedsUpdate)
        {
            await InvokeAsync(StateHasChanged);
        }
    }

    /// <summary>Chapter label, contents href, and whether the visible page already has a bookmark.</summary>
    [JSInvokable]
    public Task OnPlace(string? chapter, string? href, int bookmarkId)
    {
        string? nextChapter = string.IsNullOrWhiteSpace(chapter) ? null : chapter;
        if (string.Equals(currentChapter, nextChapter, StringComparison.Ordinal)
            && string.Equals(currentHref, href, StringComparison.Ordinal)
            && visibleBookmarkId == bookmarkId)
        {
            return Task.CompletedTask;
        }

        currentChapter = nextChapter;
        currentHref = href;
        visibleBookmarkId = bookmarkId;
        return InvokeAsync(StateHasChanged);
    }

    [JSInvokable]
    public async Task<bool> OnCreateHighlight(string text, string? location, int? page, string? chapter, bool openNote)
    {
        if (book is null || string.IsNullOrWhiteSpace(text))
        {
            return false;
        }

        var result = await HighlightService.CreateAsync(Id, new CreateHighlightRequest
        {
            Text = text,
            Location = location,
            PageNumber = page,
            Chapter = chapter,
        });
        if (!result.IsSuccess)
        {
            await ToastAsync(L[ShelfwardenStrings.Reader.CouldNotHighlight]);
            return false;
        }

        highlights.Add(result.Value);
        await SyncHighlightsAsync();
        if (openNote)
        {
            BeginHighlightNote(result.Value);
        }

        await InvokeAsync(StateHasChanged);
        return true;
    }

    [JSInvokable]
    public async Task<bool> OnDeleteHighlight(int id)
    {
        var passage = highlights.FirstOrDefault(h => h.Id == id);
        if (passage is null)
        {
            return false;
        }

        await DeleteHighlightAsync(passage);
        return true;
    }

    [JSInvokable]
    public Task OnEditHighlightNote(int id)
    {
        var passage = highlights.FirstOrDefault(h => h.Id == id);
        if (passage is null)
        {
            return Task.CompletedTask;
        }

        BeginHighlightNote(passage);
        return InvokeAsync(StateHasChanged);
    }

    protected override async Task OnAfterRenderAsync(bool firstRender)
    {
        if (book is null || jsMounted)
        {
            return;
        }

        if (book.FileFormat is not EbookFormat.Epub and not EbookFormat.Pdf)
        {
            jsMounted = true;
            return;
        }

        string fileUrl = $"/files/{Id}";

        try
        {
            if (book.FileFormat == EbookFormat.Epub)
            {
                await MountEpubAsync(fileUrl);
            }
            else
            {
                await MountPdfAsync(fileUrl);
            }

            jsMounted = true;
            await SyncReaderChromeAsync();
            await JumpToQueryAsync();
        }
        catch (Exception ex) when (IsBenignJsInteropFailure(ex))
        {
            selfRef?.Dispose();
            selfRef = null;
        }
        catch (Exception)
        {
            selfRef?.Dispose();
            selfRef = null;
            loadError = "Could not initialize the reader for this book.";
            jsMounted = true;
            await InvokeAsync(StateHasChanged);
        }
    }

    protected override async Task OnParametersSetAsync()
    {
        if (lastHandledBookId == Id)
        {
            if (jsMounted)
            {
                await JumpToQueryAsync();
            }

            return;
        }

        if (lastHandledBookId >= 0)
        {
            await TearDownReaderInteropAsync();
        }

        ResetTransientReaderState();

        var result = await BookService.GetByIdAsync(Id);
        if (!result.IsSuccess)
        {
            loadError = result.Status switch
            {
                ResultStatus.NotFound => "Book not found",
                ResultStatus.Unauthorized => "You need to sign in to read books",
                _ => "Failed to load book",
            };
            book = null;
            lastHandledBookId = Id;
            return;
        }

        book = result.Value;
        loadError = null;
        lastHandledBookId = Id;
        await LoadBookmarksAsync();
        await LoadHighlightsAsync();
    }

    private string DefaultBookmarkTitle(BookmarkDto bm)
        => bm.PageNumber.HasValue
            ? L[ShelfwardenStrings.BookDetail.Page, bm.PageNumber]
            : L[ShelfwardenStrings.BookDetail.SavedSpot];

    private static bool IsBenignJsInteropFailure(Exception ex)
        => ex is JSDisconnectedException or OperationCanceledException;

    private async Task ToggleBookmarkAsync()
    {
        if (book is null)
        {
            return;
        }

        ReaderSpot? spot = null;
        try
        {
            spot = await JS.InvokeAsync<ReaderSpot?>("shelfwardenReader.getSpot");
        }
        catch (JSDisconnectedException)
        {
            return;
        }

        if (spot is not null && spot.BookmarkId > 0)
        {
            var existing = bookmarks.FirstOrDefault(b => b.Id == spot.BookmarkId);
            if (existing is not null)
            {
                await DeleteBookmarkAsync(existing);
            }

            return;
        }

        int? pageNumber = null;
        string? cfi = null;
        if (book.FileFormat == EbookFormat.Epub)
        {
            cfi = spot?.Cfi ?? lastSavedCfi;
            if (string.IsNullOrEmpty(cfi))
            {
                return;
            }
        }
        else if (book.FileFormat == EbookFormat.Pdf)
        {
            pageNumber = spot?.Page is > 0 ? spot.Page : pdfCurrentPage > 0 ? pdfCurrentPage : 1;
        }

        string? chapter = string.IsNullOrWhiteSpace(spot?.Chapter) ? currentChapter : spot!.Chapter;
        var result = await BookmarkService.CreateAsync(Id, new CreateBookmarkRequest
        {
            Title = string.IsNullOrWhiteSpace(chapter) ? $"Page @ {DateTime.Now:HH:mm}" : chapter,
            PageNumber = pageNumber,
            Location = cfi,
            Excerpt = spot?.Excerpt,
            Chapter = chapter,
        });
        if (result.IsSuccess)
        {
            bookmarks.Add(result.Value);
            await SyncBookmarksAsync();
        }
    }

    private async Task DeleteBookmarkAsync(BookmarkDto bm)
    {
        var result = await BookmarkService.DeleteAsync(bm.Id);
        if (!result.IsSuccess)
        {
            return;
        }

        bookmarks.Remove(bm);
        if (visibleBookmarkId == bm.Id)
        {
            visibleBookmarkId = 0;
        }

        await SyncBookmarksAsync();
    }

    private async Task RemoveVisibleBookmarkAsync()
    {
        var bm = bookmarks.FirstOrDefault(b => b.Id == visibleBookmarkId);
        if (bm is not null)
        {
            await DeleteBookmarkAsync(bm);
        }
    }

    private async Task GotoBookmarkAsync(BookmarkDto bm)
    {
        if (book is null)
        {
            return;
        }

        if (book.FileFormat == EbookFormat.Epub && !string.IsNullOrEmpty(bm.Location))
        {
            await InvokeReaderAsync("gotoEpub", bm.Location);
        }
        else if (book.FileFormat == EbookFormat.Pdf && bm.PageNumber.HasValue)
        {
            await InvokeReaderAsync("gotoPdfPage", bm.PageNumber.Value);
        }

        panelOpen = false;
    }

    private async Task DeleteHighlightAsync(HighlightDto passage)
    {
        var result = await HighlightService.DeleteAsync(passage.Id);
        if (!result.IsSuccess)
        {
            return;
        }

        highlights.Remove(passage);
        if (noteKind == NoteTarget.Highlight && noteId == passage.Id)
        {
            CancelNote();
        }

        await SyncHighlightsAsync();
    }

    private async Task GotoHighlightAsync(HighlightDto passage)
    {
        if (book is null)
        {
            return;
        }

        if (book.FileFormat == EbookFormat.Epub && !string.IsNullOrEmpty(passage.Location))
        {
            await InvokeReaderAsync("gotoEpub", passage.Location);
        }
        else if (book.FileFormat == EbookFormat.Pdf && passage.PageNumber.HasValue)
        {
            await InvokeReaderAsync("gotoPdfPage", passage.PageNumber.Value);
        }

        panelOpen = false;
    }

    private void BeginHighlightNote(HighlightDto passage)
    {
        noteKind = NoteTarget.Highlight;
        noteId = passage.Id;
        noteQuote = passage.Text;
        noteDraft = passage.Note ?? string.Empty;
        showSettings = false;
    }

    private void BeginBookmarkNote(BookmarkDto bm)
    {
        noteKind = NoteTarget.Bookmark;
        noteId = bm.Id;
        noteQuote = string.IsNullOrWhiteSpace(bm.Excerpt) ? bm.Title ?? string.Empty : bm.Excerpt;
        noteDraft = bm.Note ?? string.Empty;
        showSettings = false;
    }

    private void CancelNote()
    {
        noteKind = NoteTarget.None;
        noteId = null;
        noteQuote = string.Empty;
        noteDraft = string.Empty;
    }

    private async Task SaveNoteAsync()
    {
        if (noteId is null)
        {
            return;
        }

        noteSaving = true;
        try
        {
            if (noteKind == NoteTarget.Highlight)
            {
                var result = await HighlightService.UpdateAsync(noteId.Value, new UpdateHighlightRequest { Note = noteDraft });
                if (result.IsSuccess)
                {
                    ReplaceHighlight(result.Value);
                    CancelNote();
                }
            }
            else if (noteKind == NoteTarget.Bookmark)
            {
                var bm = bookmarks.FirstOrDefault(b => b.Id == noteId.Value);
                var result = await BookmarkService.UpdateAsync(noteId.Value, new UpdateBookmarkRequest
                {
                    Title = bm?.Title,
                    Note = noteDraft,
                });
                if (result.IsSuccess)
                {
                    ReplaceBookmark(result.Value);
                    CancelNote();
                }
            }
        }
        finally
        {
            noteSaving = false;
        }
    }

    private async Task GoToTocAsync(TocEntry entry)
    {
        if (book?.FileFormat == EbookFormat.Pdf && int.TryParse(entry.Href, NumberStyles.Integer, CultureInfo.InvariantCulture, out int page))
        {
            await InvokeReaderAsync("gotoPdfPage", page);
        }
        else
        {
            await InvokeReaderAsync("gotoEpubHref", entry.Href);
        }

        panelOpen = false;
    }

    private void TogglePanel()
    {
        panelOpen = !panelOpen;
        if (panelOpen)
        {
            showSettings = false;
        }
    }

    private async Task ToggleSettingsAsync()
    {
        if (showSettings)
        {
            showSettings = false;
            return;
        }

        await LoadPrefsAsync();
        showSettings = true;
        panelOpen = false;
    }

    private void CloseOverlays()
    {
        panelOpen = false;
        showSettings = false;
        CancelNote();
    }

    private async Task HandleShellKeyDown(KeyboardEventArgs e)
    {
        if (e.Key == "Escape")
        {
            CloseOverlays();
            return;
        }

        if (showSettings || noteKind != NoteTarget.None)
        {
            return;
        }

        if (book?.FileFormat == EbookFormat.Epub)
        {
            await HandleEpubKeyDown(e);
        }
        else if (book?.FileFormat == EbookFormat.Pdf)
        {
            await HandlePdfKeyDown(e);
        }
    }

    private async Task HandleEpubKeyDown(KeyboardEventArgs e)
    {
        if (e.Key == "Home")
        {
            await InvokeReaderAsync("firstEpubPage");
        }
        else if (e.Key == "ArrowLeft")
        {
            await InvokeReaderAsync("prevPage");
        }
        else if (e.Key == "ArrowRight")
        {
            await InvokeReaderAsync("nextPage");
        }
    }

    private async Task HandlePdfKeyDown(KeyboardEventArgs e)
    {
        if (e.Key == "Home")
        {
            await InvokeReaderAsync("gotoPdfPage", 1);
        }
        else if (e.Key is "ArrowLeft" or "PageUp")
        {
            await InvokeReaderAsync("prevPdfPage");
        }
        else if (e.Key is "ArrowRight" or "PageDown")
        {
            await InvokeReaderAsync("nextPdfPage");
        }
    }

    private async Task InvokeReaderAsync(string method, params object?[] args)
    {
        try
        {
            if (args.Length == 0)
            {
                await JS.InvokeVoidAsync($"shelfwardenReader.{method}");
            }
            else
            {
                await JS.InvokeVoidAsync($"shelfwardenReader.{method}", args);
            }
        }
        catch (JSDisconnectedException) { }
    }

    private async Task LoadBookmarksAsync()
    {
        var result = await BookmarkService.ListAsync(Id);
        if (result.IsSuccess)
        {
            bookmarks.Clear();
            bookmarks.AddRange(result.Value);
        }
    }

    private async Task LoadHighlightsAsync()
    {
        var result = await HighlightService.ListAsync(Id);
        if (result.IsSuccess)
        {
            highlights.Clear();
            highlights.AddRange(result.Value);
        }
    }

    private async Task MountEpubAsync(string fileUrl)
    {
        string? resumeCfi = string.IsNullOrWhiteSpace(StartAt) ? null : StartAt;
        var progressResult = await BookService.GetProgressAsync(Id);
        if (progressResult.IsSuccess && progressResult.Value is BookProgressDto dto)
        {
            resumeCfi ??= dto.Location;
            progressPercent = dto.Percentage;
        }

        appliedStartAt = StartAt;
        selfRef = DotNetObjectReference.Create(this);
        await JS.InvokeVoidAsync("shelfwardenReader.mountEpub", "epub-viewer", fileUrl, selfRef, resumeCfi);
    }

    private async Task MountPdfAsync(string fileUrl)
    {
        int? resumePage = StartPage;
        var progressResult = await BookService.GetProgressAsync(Id);
        if (progressResult.IsSuccess && progressResult.Value is BookProgressDto dto)
        {
            progressPercent = dto.Percentage;
            lastSavedAt = dto.LastReadAt;
            resumePage ??= dto.PageNumber;
        }

        appliedStartPage = StartPage;
        selfRef = DotNetObjectReference.Create(this);
        var mount = await JS.InvokeAsync<PdfMountResult>(
            "shelfwardenReader.mountPdf", "pdf-viewer", fileUrl, selfRef, resumePage);
        pdfPageCount = mount.PageCount;
        pdfCurrentPage = resumePage ?? 1;
    }

    private async Task JumpToQueryAsync()
    {
        if (!string.IsNullOrWhiteSpace(StartAt) && !string.Equals(StartAt, appliedStartAt, StringComparison.Ordinal))
        {
            appliedStartAt = StartAt;
            await InvokeReaderAsync("gotoEpub", StartAt);
        }
        else if (StartPage.HasValue && StartPage != appliedStartPage)
        {
            appliedStartPage = StartPage;
            await InvokeReaderAsync("gotoPdfPage", StartPage.Value);
        }
    }

    private async Task SyncReaderChromeAsync()
    {
        try
        {
            await JS.InvokeVoidAsync("shelfwardenReader.setLabels", new
            {
                highlight = L[ShelfwardenStrings.Reader.Highlight].Value,
                deleteHighlight = L[ShelfwardenStrings.Reader.DeleteHighlight].Value,
                copy = L[ShelfwardenStrings.Common.Copy].Value,
                note = L[ShelfwardenStrings.Common.Notes].Value,
                copied = L[ShelfwardenStrings.Reader.Copied].Value,
            });
            await SyncBookmarksAsync();
            await SyncHighlightsAsync();
            var items = await JS.InvokeAsync<TocItem[]>("shelfwardenReader.getToc");
            toc.Clear();
            if (items is not null)
            {
                toc.AddRange(items.Select(item => new TocEntry(item.Label ?? string.Empty, item.Href ?? string.Empty, item.Depth)));
            }

            await LoadPrefsAsync();
            await InvokeAsync(StateHasChanged);
        }
        catch (Exception ex) when (IsBenignJsInteropFailure(ex))
        {
        }
    }

    private async Task SyncBookmarksAsync()
    {
        try
        {
            await JS.InvokeVoidAsync(
                "shelfwardenReader.setBookmarks",
                bookmarks.Select(b => new { id = b.Id, location = b.Location, page = b.PageNumber }).ToArray());
        }
        catch (JSDisconnectedException) { }
    }

    private async Task SyncHighlightsAsync()
    {
        try
        {
            await JS.InvokeVoidAsync(
                "shelfwardenReader.setHighlights",
                highlights.Select(h => new { id = h.Id, location = h.Location, page = h.PageNumber, text = h.Text }).ToArray());
        }
        catch (JSDisconnectedException) { }
    }

    private async Task LoadPrefsAsync()
    {
        try
        {
            var prefs = await JS.InvokeAsync<ReadingPrefs?>("shelfwardenReader.getReadingPrefs");
            if (prefs is null)
            {
                return;
            }

            pageTheme = prefs.Theme is "sepia" or "dark" ? prefs.Theme : "light";
            typeSize = Math.Clamp(prefs.FontScale * 100, 70, 220);
            marginPx = Math.Clamp(prefs.Margin, 8, 110);
            lineHeight = Math.Clamp(prefs.LineHeight, 1.2, 2.2);
            pageFill = Math.Clamp(prefs.Fill, 55, 100);
            twoPages = prefs.TwoUp;
            scrollMode = prefs.Scroll;
            justify = prefs.Justify;
            hyphenate = prefs.Hyphenate;
        }
        catch (JSDisconnectedException) { }
    }

    private Task PushPrefsAsync() => InvokeReaderAsync("setReadingPrefs", new
    {
        theme = pageTheme,
        fontScale = typeSize / 100d,
        margin = marginPx,
        lineHeight,
        fill = pageFill,
        twoUp = twoPages,
        scroll = scrollMode,
        justify,
        hyphenate,
    });

    private async Task OnTypeSize(ChangeEventArgs e)
    {
        if (double.TryParse(Convert.ToString(e.Value, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out double value))
        {
            typeSize = Math.Clamp(value, 70, 220);
            await PushPrefsAsync();
        }
    }

    private async Task StepTypeSize(double delta)
    {
        typeSize = Math.Clamp(typeSize + delta, 70, 220);
        await PushPrefsAsync();
    }

    private async Task OnMargin(ChangeEventArgs e)
    {
        if (int.TryParse(Convert.ToString(e.Value, CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out int value))
        {
            marginPx = Math.Clamp(value, 8, 110);
            await PushPrefsAsync();
        }
    }

    private async Task StepMargin(int delta)
    {
        marginPx = Math.Clamp(marginPx + delta, 8, 110);
        await PushPrefsAsync();
    }

    private async Task OnLineHeight(ChangeEventArgs e)
    {
        if (double.TryParse(Convert.ToString(e.Value, CultureInfo.InvariantCulture), NumberStyles.Float, CultureInfo.InvariantCulture, out double value))
        {
            lineHeight = Math.Clamp(value, 1.2, 2.2);
            await PushPrefsAsync();
        }
    }

    private async Task StepLine(double delta)
    {
        lineHeight = Math.Round(Math.Clamp(lineHeight + delta, 1.2, 2.2), 2);
        await PushPrefsAsync();
    }

    private async Task OnFill(ChangeEventArgs e)
    {
        if (int.TryParse(Convert.ToString(e.Value, CultureInfo.InvariantCulture), NumberStyles.Integer, CultureInfo.InvariantCulture, out int value))
        {
            pageFill = Math.Clamp(value, 55, 100);
            await PushPrefsAsync();
        }
    }

    private async Task StepFill(int delta)
    {
        pageFill = Math.Clamp(pageFill + delta, 55, 100);
        await PushPrefsAsync();
    }

    private async Task SetThemeAsync(string theme)
    {
        pageTheme = theme;
        await PushPrefsAsync();
    }

    private async Task OnTwoPages(ChangeEventArgs e)
    {
        twoPages = e.Value is bool on && on;
        await PushPrefsAsync();
    }

    private async Task OnScroll(ChangeEventArgs e)
    {
        scrollMode = e.Value is bool on && on;
        await PushPrefsAsync();
    }

    private async Task OnJustify(ChangeEventArgs e)
    {
        justify = e.Value is bool on && on;
        await PushPrefsAsync();
    }

    private async Task OnHyphenate(ChangeEventArgs e)
    {
        hyphenate = e.Value is bool on && on;
        await PushPrefsAsync();
    }

    private async Task CopyTextAsync(string? text)
    {
        if (string.IsNullOrWhiteSpace(text))
        {
            return;
        }

        try
        {
            await JS.InvokeVoidAsync("shelfwardenReader.copyText", text);
        }
        catch (JSDisconnectedException) { }
    }

    private async Task ExportAllAsync()
    {
        if (panelTab == ReaderTab.Bookmarks)
        {
            await DownloadAsync(BuildBookmarkExport(bookmarks), "bookmarks");
        }
        else if (panelTab == ReaderTab.Passages)
        {
            await DownloadAsync(BuildHighlightExport(highlights), "passages");
        }
    }

    private Task ExportBookmarkAsync(BookmarkDto bm) => DownloadAsync(BuildBookmarkExport([bm]), "bookmark");

    private Task ExportHighlightAsync(HighlightDto passage) => DownloadAsync(BuildHighlightExport([passage]), "passage");

    private string BuildBookmarkExport(IEnumerable<BookmarkDto> rows)
    {
        var lines = new List<string> { $"{L[ShelfwardenStrings.Common.Bookmarks]} — {book?.Title}", string.Empty };
        foreach (var bm in rows)
        {
            string quote = string.IsNullOrWhiteSpace(bm.Excerpt) ? bm.Title ?? DefaultBookmarkTitle(bm) : bm.Excerpt!;
            lines.Add("\"" + quote + "\"");
            if (!string.IsNullOrWhiteSpace(bm.Chapter))
            {
                lines.Add("— " + bm.Chapter);
            }

            if (!string.IsNullOrWhiteSpace(bm.Note))
            {
                lines.Add(bm.Note);
            }

            lines.Add(string.Empty);
        }

        return string.Join('\n', lines).TrimEnd() + "\n";
    }

    private string BuildHighlightExport(IEnumerable<HighlightDto> rows)
    {
        var lines = new List<string> { $"{L[ShelfwardenStrings.Reader.ExportHeading, book?.Title ?? string.Empty]}", string.Empty };
        foreach (var passage in rows)
        {
            lines.Add("\"" + passage.Text + "\"");
            if (!string.IsNullOrWhiteSpace(passage.Chapter))
            {
                lines.Add("— " + passage.Chapter);
            }

            if (!string.IsNullOrWhiteSpace(passage.Note))
            {
                lines.Add(passage.Note);
            }

            lines.Add(string.Empty);
        }

        return string.Join('\n', lines).TrimEnd() + "\n";
    }

    private async Task DownloadAsync(string text, string suffix)
    {
        string title = string.IsNullOrWhiteSpace(book?.Title) ? "book" : book!.Title;
        foreach (char c in Path.GetInvalidFileNameChars())
        {
            title = title.Replace(c, '-');
        }

        await InvokeReaderAsync("downloadText", title + " — " + suffix + ".txt", text);
    }

    private static string PassageCopyText(HighlightDto passage)
        => string.IsNullOrWhiteSpace(passage.Note) ? passage.Text : passage.Text + "\n\n" + passage.Note;

    private void ReplaceHighlight(HighlightDto updated)
    {
        int index = highlights.FindIndex(h => h.Id == updated.Id);
        if (index >= 0)
        {
            highlights[index] = updated;
        }
    }

    private void ReplaceBookmark(BookmarkDto updated)
    {
        int index = bookmarks.FindIndex(b => b.Id == updated.Id);
        if (index >= 0)
        {
            bookmarks[index] = updated;
        }
    }

    private void ResetTransientReaderState()
    {
        jsMounted = false;
        pdfPageCount = 0;
        pdfCurrentPage = 1;
        progressPercent = null;
        lastSavedAt = null;
        lastSavedCfi = null;
        panelOpen = false;
        showSettings = false;
        currentChapter = null;
        currentHref = null;
        visibleBookmarkId = 0;
        appliedStartAt = null;
        appliedStartPage = null;
        CancelNote();
        bookmarks.Clear();
        highlights.Clear();
        toc.Clear();
    }

    private async Task TearDownReaderInteropAsync()
    {
        try
        {
            await JS.InvokeVoidAsync("shelfwardenReader.disposeEpub");
            await JS.InvokeVoidAsync("shelfwardenReader.disposePdf");
            await JS.InvokeVoidAsync("shelfwardenReader.releaseReaderChromeViewport");
        }
        catch (Exception ex) when (IsBenignJsInteropFailure(ex))
        {
        }
        catch (Exception)
        {
        }

        selfRef?.Dispose();
        selfRef = null;
    }

    private async Task ToastAsync(string message)
    {
        try
        {
            await JS.InvokeVoidAsync("shelfwardenReader.toast", message);
        }
        catch (JSDisconnectedException) { }
    }

    private string? ActiveTocHref()
    {
        if (toc.Count == 0 || string.IsNullOrEmpty(currentHref))
        {
            return null;
        }

        if (book?.FileFormat == EbookFormat.Pdf
            && int.TryParse(currentHref, NumberStyles.Integer, CultureInfo.InvariantCulture, out int page))
        {
            string? match = null;
            foreach (var entry in toc)
            {
                if (int.TryParse(entry.Href, NumberStyles.Integer, CultureInfo.InvariantCulture, out int entryPage) && entryPage <= page)
                {
                    match = entry.Href;
                }
            }

            return match;
        }

        string file = FileName(currentHref);
        if (file.Length == 0)
        {
            return null;
        }

        foreach (var entry in toc)
        {
            if (string.Equals(FileName(entry.Href), file, StringComparison.OrdinalIgnoreCase))
            {
                return entry.Href;
            }
        }

        return null;
    }

    private static string FileName(string? href)
    {
        if (string.IsNullOrEmpty(href))
        {
            return string.Empty;
        }

        string path = href.Split('#')[0];
        int slash = path.LastIndexOf('/');
        return slash >= 0 ? path[(slash + 1)..] : path;
    }

    private enum ReaderTab
    {
        Contents,
        Bookmarks,
        Passages,
    }

    private enum NoteTarget
    {
        None,
        Highlight,
        Bookmark,
    }

    private sealed record TocEntry(string Label, string Href, int Depth);

    private sealed record TocItem(string? Label, string? Href, int Depth);

    private sealed record ReaderSpot(string? Cfi, int? Page, string? Excerpt, string? Chapter, int BookmarkId);

    private sealed record ReadingPrefs(
        string? Theme,
        double FontScale,
        int Margin,
        double LineHeight,
        int Fill,
        bool TwoUp,
        bool Scroll,
        bool Justify,
        bool Hyphenate);

    private record PdfMountResult(int PageCount);
}
