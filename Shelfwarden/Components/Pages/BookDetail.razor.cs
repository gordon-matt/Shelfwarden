namespace Shelfwarden.Components.Pages;

public partial class BookDetail : ComponentBase
{
    private readonly List<BookmarkDto> bookmarks = [];
    private readonly List<HighlightDto> highlights = [];
    private AudiobookDto? audiobook;
    private bool audiobookActionBusy;
    private bool audiobookSupported;
    private BookDto? book;
    private IReadOnlyList<AdditionalContentItemDto>? bookExtraContent;
    private List<BookSection>? detectedSections;
    private SectionDetectionQuality detectionQuality;
    private string? detectionWarning;
    private bool enqueuingGenerate;
    private int? extraContentTagScopeAuthorId;
    private string? generateError;
    private bool isAdministrator => UserContext.IsAdministrator();
    private bool loading = true;
    private string? pendingVoiceConfirmation;
    private Timer? pollTimer;
    private bool sectionEditorOpen;
    private bool sectionsBusy;
    private bool showPlayer;
    private bool splitByChapter;
    private bool voicePickerOpen;

    private DetailTab activeTab = DetailTab.Description;
    private int? expandedBookmarkId;
    private string bookmarkNoteDraft = string.Empty;
    private bool bookmarkNoteSaving;
    private string? bookmarkNoteFlash;
    private string bookNotesDraft = string.Empty;
    private bool bookNotesSaving;
    private string? bookNotesFlash;

    private enum DetailTab
    {
        Description,
        Bookmarks,
        Passages,
        Notes,
    }

    [Parameter]
    public int Id { get; set; }

    public ValueTask DisposeAsync()
    {
        StopPolling();
        return ValueTask.CompletedTask;
    }

    private async Task SaveRatingAsync(int rating)
    {
        if (book is null)
        {
            return;
        }

        var result = await BookUserService.SetRatingAsync(Id, rating);
        if (result.IsSuccess)
        {
            book = book with { Rating = result.Value };
        }
    }

    private void ToggleBookmark(BookmarkDto bm)
    {
        bookmarkNoteFlash = null;
        if (expandedBookmarkId == bm.Id)
        {
            expandedBookmarkId = null;
            return;
        }

        expandedBookmarkId = bm.Id;
        bookmarkNoteDraft = bm.Note ?? string.Empty;
    }

    private async Task SaveBookmarkNoteAsync(BookmarkDto bm)
    {
        bookmarkNoteSaving = true;
        bookmarkNoteFlash = null;
        try
        {
            var result = await BookmarkService.UpdateAsync(bm.Id, new UpdateBookmarkRequest
            {
                Title = bm.Title,
                Note = bookmarkNoteDraft,
            });

            if (result.IsSuccess)
            {
                int index = bookmarks.FindIndex(b => b.Id == bm.Id);
                if (index >= 0)
                {
                    bookmarks[index] = result.Value;
                }
                bookmarkNoteFlash = "Note saved.";
            }
        }
        finally
        {
            bookmarkNoteSaving = false;
        }
    }

    private async Task SaveBookNotesAsync()
    {
        bookNotesSaving = true;
        bookNotesFlash = null;
        try
        {
            var result = await BookUserService.SetNotesAsync(Id, bookNotesDraft);
            if (result.IsSuccess)
            {
                bookNotesFlash = "Notes saved.";
            }
        }
        finally
        {
            bookNotesSaving = false;
        }
    }

    protected override async Task OnParametersSetAsync()
    {
        loading = true;
        bookExtraContent = null;
        var result = await BookService.GetByIdAsync(Id);
        book = result.IsSuccess ? result.Value : null;

        bookmarks.Clear();
        highlights.Clear();
        audiobook = null;
        showPlayer = false;
        audiobookSupported = false;
        activeTab = DetailTab.Description;
        expandedBookmarkId = null;
        bookmarkNoteDraft = string.Empty;
        bookmarkNoteFlash = null;
        bookNotesDraft = string.Empty;
        bookNotesFlash = null;
        StopPolling();

        extraContentTagScopeAuthorId = book?.Authors.FirstOrDefault()?.Id;

        if (book is not null)
        {
            var bmTask = BookmarkService.ListAsync(Id);
            var highlightTask = HighlightService.ListAsync(Id);
            var contentTask = ContentService.GetForBookAsync(Id);
            var bookUserTask = BookUserService.GetAsync(Id);
            await Task.WhenAll(bmTask, highlightTask, contentTask, bookUserTask);

            if (bmTask.Result.IsSuccess)
            {
                bookmarks.AddRange(bmTask.Result.Value);
            }

            if (highlightTask.Result.IsSuccess)
            {
                highlights.AddRange(highlightTask.Result.Value);
            }

            if (bookUserTask.Result.IsSuccess)
            {
                bookNotesDraft = bookUserTask.Result.Value.Notes ?? string.Empty;
            }

            if (contentTask.Result.IsSuccess)
            {
                bookExtraContent = contentTask.Result.Value;
            }

            audiobookSupported = book.FileFormat is EbookFormat.Epub or EbookFormat.Pdf;
            if (audiobookSupported)
            {
                await RefreshAudiobookStatusAsync();
                EnsurePollingMatchesState();
            }
        }

        loading = false;
    }

    private string DefaultBookmarkTitle(BookmarkDto bm)
        => bm.PageNumber.HasValue
            ? L[ShelfwardenStrings.BookDetail.Page, bm.PageNumber]
            : L[ShelfwardenStrings.BookDetail.SavedSpot];

    private static string FormatBytes(long bytes)
    {
        string[] units = ["B", "KB", "MB", "GB", "TB"];
        double value = bytes;
        int unit = 0;
        while (value >= 1024 && unit < units.Length - 1)
        {
            value /= 1024;
            unit++;
        }
        return $"{value:0.##} {units[unit]}";
    }

    private static string FormatDuration(double seconds)
    {
        var ts = TimeSpan.FromSeconds(seconds);
        return ts.TotalHours >= 1
            ? $"{(int)ts.TotalHours}h {ts.Minutes}m"
            : ts.TotalMinutes >= 1
                ? $"{ts.Minutes}m {ts.Seconds}s"
                : $"{ts.Seconds}s";
    }

    private string FormatState(AudiobookState state) => state switch
    {
        AudiobookState.Pending => L[ShelfwardenStrings.BookDetail.Queued],
        AudiobookState.Running => L[ShelfwardenStrings.BookDetail.Generating],
        AudiobookState.Completed => L[ShelfwardenStrings.BookDetail.Ready],
        AudiobookState.Failed => L[ShelfwardenStrings.BookDetail.Failed],
        _ => "—",
    };

    /// <summary>
    /// FFmpeg merge + AAC encode after all PCM chunks exist. We key off <see cref="AudiobookDto.CurrentStage"/>
    /// first; if counts show 100% while still running we infer stitching unless the worker
    /// hasn't flipped the label yet (still "Synthesising…").
    /// </summary>
    private static bool IsStitchingPhase(AudiobookDto a)
    {
        if (a.State != AudiobookState.Running)
        {
            return false;
        }

        if (!string.IsNullOrWhiteSpace(a.CurrentStage)
            && a.CurrentStage.Contains("Stitch", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        if (a.TotalChunks <= 0 || a.CompletedChunks < a.TotalChunks)
        {
            return false;
        }

        // All chunks accounted for but job still running — must be final I/O unless we're in
        // the sub-second window before CurrentStage updates away from Synthesising.
        return string.IsNullOrWhiteSpace(a.CurrentStage) || !a.CurrentStage.Contains("Synthes", StringComparison.OrdinalIgnoreCase);
    }

    private static string StatusBadgeClass(AudiobookState state) => state switch
    {
        AudiobookState.Pending => "text-bg-info",
        AudiobookState.Running => "text-bg-primary",
        AudiobookState.Completed => "text-bg-success",
        AudiobookState.Failed => "text-bg-danger",
        _ => "text-bg-secondary",
    };

    private async Task CancelAudiobookGenerationAsync()
    {
        if (audiobook is null)
        {
            return;
        }

        string msg = audiobook.State == AudiobookState.Failed
            ? L[ShelfwardenStrings.BookDetail.ClearFailedConfirm]
            : L[ShelfwardenStrings.BookDetail.CancelConfirm];
        if (!await Dialogs.ConfirmAsync(L[ShelfwardenStrings.BookDetail.Audiobook], msg, L[ShelfwardenStrings.Common.Remove], isDestructive: true))
        {
            return;
        }

        audiobookActionBusy = true;
        generateError = null;
        try
        {
            var result = await AudiobookService.CancelAsync(Id);
            if (!result.IsSuccess)
            {
                generateError = result.Errors.FirstOrDefault() ?? L[ShelfwardenStrings.BookDetail.CouldNotCancel];
                return;
            }

            audiobook = null;
            showPlayer = false;
            StopPolling();
            await RefreshAudiobookStatusAsync();
            EnsurePollingMatchesState();
        }
        finally
        {
            audiobookActionBusy = false;
        }
    }

    private void CancelGenerate()
    {
        pendingVoiceConfirmation = null;
        generateError = null;
    }

    private void CloseSectionEditor() => sectionEditorOpen = false;

    private void CloseVoicePicker() => voicePickerOpen = false;

    private async Task ConfirmGenerateAsync()
    {
        if (string.IsNullOrEmpty(pendingVoiceConfirmation) || !isAdministrator)
        {
            return;
        }

        enqueuingGenerate = true;
        generateError = null;
        try
        {
            var result = await AudiobookService.GenerateAsync(Id, new GenerateAudiobookRequest
            {
                VoiceName = pendingVoiceConfirmation,
                SplitByChapter = splitByChapter,
                Sections = detectedSections,
            });

            if (!result.IsSuccess)
            {
                generateError = result.Errors.FirstOrDefault() ?? L[ShelfwardenStrings.BookDetail.CouldNotStart];
                return;
            }

            audiobook = result.Value;
            pendingVoiceConfirmation = null;
            showPlayer = false;
            EnsurePollingMatchesState();
        }
        finally
        {
            enqueuingGenerate = false;
        }
    }

    private async Task DeleteAsync()
    {
        var result = await BookService.DeleteAsync(Id);
        if (result.IsSuccess)
        {
            NavigationManager.NavigateTo("books");
        }
    }

    private async Task DeleteChapterAsync(int chapterIndex)
    {
        if (audiobook?.State != AudiobookState.Completed || !audiobook.SplitByChapter)
        {
            return;
        }

        var chapter = audiobook.Chapters?.FirstOrDefault(c => c.Index == chapterIndex);
        string label = chapter is not null ? chapter.Title : $"chapter {chapterIndex + 1}";
        if (!await Dialogs.ConfirmAsync(
                L[ShelfwardenStrings.BookDetail.RemoveChapter],
                L[ShelfwardenStrings.BookDetail.RemoveChapterConfirm, label],
                L[ShelfwardenStrings.Common.Remove],
                isDestructive: true))
        {
            return;
        }

        audiobookActionBusy = true;
        generateError = null;
        try
        {
            var result = await AudiobookService.DeleteChapterAsync(Id, chapterIndex);
            if (!result.IsSuccess)
            {
                generateError = result.Errors.FirstOrDefault() ?? L[ShelfwardenStrings.BookDetail.CouldNotDeleteChapter];
                return;
            }

            audiobook = result.Value;
            if (audiobook.State == AudiobookState.None)
            {
                showPlayer = false;
            }

            await RefreshAudiobookStatusAsync();
            EnsurePollingMatchesState();
        }
        finally
        {
            audiobookActionBusy = false;
        }
    }

    private async Task DeleteFinishedAudiobookAsync()
    {
        if (audiobook?.State != AudiobookState.Completed)
        {
            return;
        }

        if (!await Dialogs.ConfirmAsync(
                L[ShelfwardenStrings.BookDetail.DeleteAudiobook],
                L[ShelfwardenStrings.BookDetail.DeleteAudiobookConfirm],
                L[ShelfwardenStrings.Common.Delete],
                isDestructive: true))
        {
            return;
        }

        audiobookActionBusy = true;
        generateError = null;
        try
        {
            var result = await AudiobookService.DeleteAsync(Id);
            if (!result.IsSuccess)
            {
                generateError = result.Errors.FirstOrDefault() ?? L[ShelfwardenStrings.BookDetail.CouldNotDeleteAudiobook];
                return;
            }

            audiobook = null;
            showPlayer = false;
            StopPolling();
            await RefreshAudiobookStatusAsync();
            EnsurePollingMatchesState();
        }
        finally
        {
            audiobookActionBusy = false;
        }
    }

    /// <summary>
    /// Start (or stop) the background poller depending on whether the current audiobook is in
    /// a non-terminal state. We use a Timer rather than a Task.Delay loop so the page is happy
    /// to be disposed without waiting for the next tick.
    /// </summary>
    private void EnsurePollingMatchesState()
    {
        bool needsPolling = audiobook is { State: AudiobookState.Pending or AudiobookState.Running };
        if (needsPolling && pollTimer is null)
        {
            pollTimer = new System.Threading.Timer(async _ =>
            {
                try
                {
                    await InvokeAsync(async () =>
                    {
                        await RefreshAudiobookStatusAsync();
                        EnsurePollingMatchesState();
                        StateHasChanged();
                    });
                }
                catch
                {
                    // Page is being torn down; the timer will be disposed shortly.
                }
            }, state: null, dueTime: TimeSpan.FromSeconds(3), period: TimeSpan.FromSeconds(3));
        }
        else if (!needsPolling && pollTimer is not null)
        {
            StopPolling();
        }
    }

    private void OnContentItemRenamed(AdditionalContentItemDto renamed)
    {
        if (bookExtraContent is null)
        {
            return;
        }

        bookExtraContent = bookExtraContent
            .Select(i => i.Id == renamed.Id ? renamed : i)
            .ToList();
    }

    private void OnSectionsContinue()
    {
        sectionEditorOpen = false;
        generateError = null;
        voicePickerOpen = true;
    }

    /// <summary>The section editor rebuilt the plan from manually-placed PDF chapter markers.</summary>
    private void OnSectionsRebuilt(List<BookSection> sections)
    {
        detectedSections = sections;
        detectionQuality = SectionDetectionQuality.Structured;
        detectionWarning = null;
    }

    private void OnSplitByChapterChanged(bool value) => splitByChapter = value;

    private void OnVoiceBack()
    {
        voicePickerOpen = false;
        sectionEditorOpen = true;
    }

    private void OnVoiceSelected(string voiceName)
    {
        voicePickerOpen = false;
        pendingVoiceConfirmation = voiceName;
        generateError = null;
    }

    private async Task RefreshAudiobookStatusAsync()
    {
        var status = await AudiobookService.GetStatusAsync(Id);
        if (status.IsSuccess)
        {
            audiobook = status.Value;
        }
    }

    private async Task RefreshExtraContentAsync()
    {
        var result = await ContentService.GetForBookAsync(Id);
        if (result.IsSuccess)
        {
            bookExtraContent = result.Value;
        }
    }

    private string BookmarkHref(BookmarkDto bm)
    {
        if (!string.IsNullOrEmpty(bm.Location))
        {
            return $"read/{Id}?at={Uri.EscapeDataString(bm.Location)}";
        }

        if (bm.PageNumber.HasValue)
        {
            return $"read/{Id}?page={bm.PageNumber.Value}";
        }

        return $"read/{Id}";
    }

    private string HighlightHref(HighlightDto passage)
    {
        if (!string.IsNullOrEmpty(passage.Location)
            && passage.Location.Contains("epubcfi", StringComparison.Ordinal))
        {
            return $"read/{Id}?at={Uri.EscapeDataString(passage.Location)}";
        }

        if (passage.PageNumber.HasValue)
        {
            return $"read/{Id}?page={passage.PageNumber.Value}";
        }

        return $"read/{Id}";
    }

    private async Task RemoveHighlightAsync(HighlightDto passage)
    {
        var result = await HighlightService.DeleteAsync(passage.Id);
        if (result.IsSuccess)
        {
            highlights.Remove(passage);
        }
    }

    private async Task RemoveBookmarkAsync(BookmarkDto bm)
    {
        var result = await BookmarkService.DeleteAsync(bm.Id);
        if (result.IsSuccess)
        {
            bookmarks.Remove(bm);
        }
    }

    /// <summary>
    /// Entry point for both "Generate Audio" and "Regenerate": parse the book into reviewable
    /// sections and open the section editor. Voice selection follows once the user has chosen
    /// what to read and whether to split into chapters.
    /// </summary>
    private async Task StartGenerateFlowAsync()
    {
        if (!isAdministrator)
        {
            return;
        }

        generateError = null;
        detectedSections = null;
        detectionWarning = null;
        detectionQuality = SectionDetectionQuality.Structured;
        splitByChapter = audiobook?.SplitByChapter ?? false;
        sectionEditorOpen = true;
        sectionsBusy = true;
        StateHasChanged();

        var result = await AudiobookService.GetSectionsAsync(Id);
        if (result.IsSuccess)
        {
            detectedSections = result.Value.Sections.ToList();
            detectionQuality = result.Value.Quality;
            detectionWarning = result.Value.Warning;
            // Prefer the live audiobook's split choice (during regenerate); otherwise use the value
            // remembered on the book from the last generation.
            splitByChapter = audiobook?.SplitByChapter ?? result.Value.SplitByChapter;
        }
        else
        {
            generateError = result.Errors.FirstOrDefault() ?? "Could not analyse this book's chapters.";
            sectionEditorOpen = false;
        }

        sectionsBusy = false;
    }

    private void StopPolling()
    {
        pollTimer?.Dispose();
        pollTimer = null;
    }

    private void ToggleListen() => showPlayer = !showPlayer;
}