---
title: Songs and the library
summary: Add, import, find, transpose and edit songs.
---

Every song in Gigboy is stored as plain **ChordPro** text, so your songs are never locked into the app: you can always download them as ordinary files.

## The library

The **Library** is every song your band owns. Click a song to open it. The list/grid switch at the top right changes how songs are displayed.

![The band library.](library)

### Search, sort and filter

- Type in the search box to match **title, artist, tags or language**.
- The sort menu orders songs by name, artist, language or date added.
- **Filters** narrows the list by musical key and by tempo (slow, mid, upbeat, fast), and under **Has** to songs with tabs, recordings, notes, attachments or stems.

![Filtering by key and tempo.](library-filters)

## Adding songs

You have four ways to get a song in:

- **Write it**: press **New song** at the top of the Library and fill in the form (see [Writing a song](#writing-a-song)).
- **Import files**: press **Import** at the top of the Library ("Import song files or a zip backup"). Drop in ChordPro or OnSong files, or a whole `.zip` backup or SongbookPro backup (`.sbpbackup`), and Gigboy converts them. PDFs become songs too, named after the file, with the PDF as the chart (see [PDF sheets](#pdf-sheets)).
- **Paste a chart** — paste a chord sheet from Ultimate Guitar, Chordify or CifraClub into the lyrics box and Gigboy converts it to ChordPro. Chords written in solfège (Do Re Mi) are recognised too.
- **From Ultimate Guitar** — see [below](#from-ultimate-guitar).

> **Tip:** Choose a list under **Save to song list** on the form, or add the song while you are looking at a songlist, to file it straight away.

## From Ultimate Guitar

Press the guitar button at the top of the Library, or **Ultimate Guitar** above the lyrics box on the song form. (If you don't see them, whoever runs your Gigboy has turned Ultimate Guitar search off. Importing from the app, below, still works.)

- **Search** for a song or artist and pick a version. The list shows each version's type and rating, best-rated first. Gigboy fills in the title, artist, key, capo and chords. Check them over, then save.
- **Paste a link** to a song on ultimate-guitar.com instead, if you've already found the one you want.

**From the Ultimate Guitar app on iPhone or iPad:** open the song, press **Share** and choose **Save to Files**. The app saves it as a file called `lyrics_tmp`. In Gigboy, open the song form, press **Import file** and pick that file. The file has no title or artist, so type those in.

**Pro and Official versions** need an Ultimate Guitar license, so they show in the search with a lock and can't be imported from there. If you have a license, use the app's **Share → Save to Files** as above. It shares whatever your license lets you see.

## Reading a song

![A song: settings, tools and the chord sheet.](song-view)

Above the chord sheet the song page has two parts:

- **Settings and tools** — one row with the **Key** and **My capo** steppers, a button for each [tool](/help/practice-tools) (tuner, tempo, notes, recorder and more), and **Concert** at the end. Each button's name is written under it, and a dot on Notes, Recorder or Files means the song already has some. The key is the band's, and the capo is your own.
- **Actions** — add to a list, update from a file, download, history, edit and delete.

### Transpose, capo and chord names

- The **−** and **+** beside **Key** move every chord down or up a semitone, and the box shows the key you're in. Once you've moved it, **Original** under the box takes you back. The key is shared: everyone in the band sees the song in it. Viewers can't change it.
- **My capo** shows the chord shapes you play with a capo on that fret: with the song in A and your capo on 2, you see G. It's your own setting, remembered on every device, and changes nothing for your bandmates. Tablature keeps its fret numbers.
- A **Capo note** by the title means the chart was written with a capo on that fret. It's only a note and changes no chords. Set or clear it when you edit the song. If the chart is already written as shapes, leave **My capo** off.
- Tapping a chord shows its diagram for your instrument: guitar, ukulele or piano. Pick yours, or none, under **Songs → Chord diagrams** in your [preferences](/help/account-and-data#preferences).
- Chords are written as letters (C D E) or in solfège (Do Re Mi), as you choose under **Songs → Chord names** in your [preferences](/help/account-and-data#preferences).

## Writing a song

Press the pencil next to the title, or **Edit** on the song page.

![The song form.](song-edit)

Fill in the title, artist, who wrote the music and the lyrics (**Music by**, **Lyrics by**), language, key, BPM, time signature, duration and tags. Add a YouTube or Spotify link to get a small player in the song's toolbar.

The **− / +** buttons next to the key set the band's transpose for the song: everyone sees it in that key, the same as moving **Key** on the song page. The chart itself isn't changed.

![The ChordPro editor.](song-edit-lyrics)

The lyrics box uses ChordPro: put chords in square brackets right where they fall in the lyrics, like `[G]Amazing [C]grace`. The buttons above the box help you:

- **Chord** marks the selected text as a chord.
- **Intro, Verse, Chorus, Bridge…** insert section markers.
- **Tab** and **Strum** add a guitar tab or a strumming pattern that can be played back.
- **Hold** adds `{hold: 8 bars}` on a line of its own above the cursor's line, with the 8 selected so you can type the number of bars. A hold like `{hold: 16 bars, Guitar solo}` marks a spot where concert mode's autoscroll holds still, for a number of bars (timed by the BPM), seconds (`{hold: 20s}`), or until tapped (`{hold}`). See [Autoscroll](/help/concert-mode#autoscroll).
- **Preview** shows how the song will look, and undo/redo are always there.

Your work is **autosaved** as you type.

## PDF sheets

A lead sheet or sheet music you got as a PDF can be the song's chart: its pages show in place of the ChordPro chart, on the song page, in [concert mode](/help/concert-mode) and when printing a setlist.

- **A new song from a PDF** — import the PDF from the Library (above), or press **Import file** on the song form and pick it. Type in the title, key and so on as usual; the ChordPro lyrics are optional.
- **An existing song** — open **Attachments**, add the PDF and press the music-sheet button next to it. Press it again to go back to the ChordPro chart. A song with no ChordPro shows the first PDF you add straight away.

The chart is the same for the whole band, and only editors can change it. Deleting the PDF puts the ChordPro chart back. In dark mode the pages are shown as light on dark, so a white page doesn't glare on stage. Your typed notes can go on a PDF sheet too.

## Edit history

Every save is kept. Open **History** on a song to see who changed what, compare two versions line by line, and restore an older one.

## Deleting and restoring

Deleting a song moves it to the **Trash** in the sidebar. Trashed songs, songlists, setlists and press kits can be restored for 30 days; after that they are gone for good.

## Downloading

**Download** on a song gives you a plain ChordPro file. To take everything at once, see [Your account and your data](/help/account-and-data).
