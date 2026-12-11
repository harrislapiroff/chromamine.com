# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Development server (serves site with live updates)
npm run serve

# Production build
npm run build

# Run the unit tests (Node's built-in test runner)
npm test

# Lint the CLI scripts and tests
npm run lint

# Check content for broken media references and frontmatter problems
npm run validate [--errors-only] [--strict]

# Remove GPS metadata from photos (see "Location metadata" below)
npm run strip-location [files...]
npm run strip-location -- --check

# Create new blog post with frontmatter and media directory
npm run blog new "<title>" [slug] [--editor <editor>] [--no-open]

# List blog posts (--sort: -date, date, title, -title)
npm run blog list [--limit <n>] [--sort <type>] [--drafts]

# Publish a draft and fill in its cross-post URLs
npm run blog publish <slug> [--mastodon <url>] [--facebook <url>]

# Copy images (default: from the clipboard) into a post's media directory,
# converting HEIC/TIFF/raw to JPEG and stripping GPS, and embed them at a line.
# Zed runs this as the "blog: insert image" task (.zed/tasks.json), bound to
# ctrl-cmd-v in markdown files.
npm run blog image <post> [files...] [--line <n>]

# Create or update a Buttondown DRAFT of a post (never sends). Renders the
# post's Liquid shortcodes and markdown extensions to plain markdown, uploads
# its images, and links everything else to chromamine.com. Needs
# BUTTONDOWN_API_KEY in .env. --dry-run prints the markdown with no network.
# One email per post: each draft is tagged with metadata.chromamine_slug, and a
# push updates that draft (or refuses if the post was already sent) rather than
# creating another. Image uploads are cached in .cache/buttondown/state.json.
npm run blog buttondown <slug> [--dry-run]

# Extract all unique dances from events to create a reference file
npm run dance extract-dances
```

## Architecture

This is an [Eleventy](https://www.11ty.dev/) static site generator project for Harris Lapiroff's personal blog.

### Key Technologies
- **Eleventy 3.0** - Static site generator
- **WebC** - Component system for templating (`src/_components/`)
- **Sass** - CSS preprocessing with automatic asset revisioning
- **ESBuild** - JavaScript bundling for client-side scripts
- **Observable JS** - Data visualization notebooks (`.ojs` files)
- **Markdown-it** - Enhanced markdown processing with plugins

### Directory Structure
- `src/` - Source files
  - `posts/` - Blog posts (`.md`, `.ojs`, `.html`)
  - `_components/` - WebC components
  - `_layouts/` - Page layouts
  - `_data/` - Global data files
  - `media/` - Static media assets
  - `dance/` - Contra dance calling event data and pages
- `_site/` - Generated site output
- `config/` - Eleventy configuration modules

### Content Types
- **Blog posts** - Support multiple formats: Markdown (`.md`), Observable notebooks (`.ojs`), HTML
- **Dance events** - YAML-based event management with calendar generation
- **Media** - Automatic image optimization and multiple format generation

### Build Process
1. WebC components are processed for templating
2. Sass files are compiled with asset revisioning
3. JavaScript is bundled with ESBuild
4. Observable notebooks are compiled to interactive HTML
5. Source files are copied alongside generated pages for transparency
6. Font files from `@ibm/plex` are copied to output

### Notable Features
- **Source file transparency** - Original `.md`/`.ojs` files are copied to output as `.txt` for viewing
- **Asset revisioning** - CSS/JS files get content-based hashes for cache busting
- **Observable notebook support** - `.ojs` files compile to interactive data visualizations
- **Dance event calendar** - Generates ICS calendar files from YAML data
- **Multi-format blog posts** - Supports Markdown, Observable, and HTML formats
- **Social preview images** - Every post gets an Instagram-story image, and
  posts without images of their own get a generated Open Graph card. Drawn with
  Satori from the rendered HTML in `config/utils/social/`; see the README.
  Renders are cached under `.cache/social-images/`, keyed by both the post
  content and a hash of the renderer's own source, so design edits invalidate
  the cache on their own.
- **Code block options** - After the language on a fenced code block,
  `title="file.js"` labels it with a filename (and a file icon), and `scroll`
  caps a long block at 15 lines with "Scroll ↑/↓" hints (`scroll=8` for 8
  lines; a block that already fits is left alone). They combine:
  ```` ```js title="eleventy.config.js" scroll=10 ````. Implemented as Shiki
  transformers in `config/markdown.js`, styled in `rich-text.webc`.

### Location Metadata

Photos in this repo must never carry GPS data. Three things enforce that, in
the order they fire:

1. **`.githooks/pre-commit`** is the guarantee. It runs
   `scripts/strip-location.mjs --staged`, which rewrites the *staged blobs* --
   not the files on disk -- so the commit is clean even when the working copy
   has drifted from what was staged. It re-syncs the working copy too whenever
   that is safe to do.
2. **`npm run validate`** re-checks every photo under `src/`. This is the
   backstop for a commit made with `--no-verify`, or a clone where
   `npm install` never ran. Location data is reported as an error. CI runs
   this on every push and pull request, and installs exiftool first so the
   check cannot pass by silently skipping.
3. **`npm run strip-location`** cleans the whole tree by hand, and
   `--check` audits without modifying anything (non-zero exit if it finds
   anything, so it is safe to wire into CI).

The hook is enabled by `git config core.hooksPath .githooks`, which the
`prepare` npm script sets on every `npm install`. Confirm it is live with
`git config core.hooksPath`.

Stripping removes the entire EXIF GPS group (`exiftool -gps:all=`), not a
hand-listed set of tags. Camera, lens, exposure, orientation and colour profile
survive, so photos render identically and the EXIF that reads as content on a
photography post is preserved. Taking the whole group matters: an earlier pass
at this repo deleted tags individually and left `GPSImgDirection` behind on two
files.

exiftool is a system dependency (`brew install exiftool`), not an npm one. The
hook fails loudly if a photo is staged and exiftool is missing; `validate`
downgrades to a warning. exiftool cannot delete metadata from QuickTime video,
so a `.mov`/`.mp4` carrying GPS aborts the commit rather than being silently
passed through.

Repo history was rewritten on 2026-09-08 to remove GPS from all past commits,
so no old commit holds coordinates either. That rewrite replaced 40 blobs and
changed the hash of every commit that touched a photo or descends from one --
871 of 873. It also dropped the GPG and SSH signatures on the 389 commits that
had them, which no rewrite can preserve.

### Data Flow
- Posts collection automatically includes all supported formats from `src/posts/`
- Dance events collection built from `src/dance/events/*.md`
- Global configuration in `src/_data/config.yaml`
- Dynamic data fetching (e.g., Flickr API) in `src/_data/flickr.js`

## Code Style

### JavaScript Style Guide
- **No semicolons**: This codebase follows a no-semicolon style
- **Single quotes**: Use single quotes for strings
- **2-space indentation**: Use 2 spaces for indentation
- **No trailing commas**: Avoid trailing commas in objects and arrays

### ESLint Configuration
`eslint.config.js` (flat config) enforces these style rules via `npm run lint`.
It currently covers `scripts/` and `test/` only; `config/` and
`eleventy.config.js` are 4-space indented and need a mechanical reformat before
they can be linted.
- `semi: ['error', 'never']` - No semicolons
- `quotes: ['error', 'single']` - Single quotes
- `indent: ['error', 2]` - 2-space indentation
- `comma-dangle: ['error', 'never']` - No trailing commas

### Date Handling
- Use `date-fns` for date manipulation and formatting
- Use `d3-array` for data processing and grouping
- Prefer semantic functions like `startOfDay()`, `endOfDay()` over manual calculations

## Dance Event Workflows

### Adding Dance Programs from Photos

When the user provides a photo of physical index cards laid out on a surface:

1. **Load the dance reference** - First read `scripts/data/dances.json` for quick dance/author lookup
2. **Check the event file structure** - Look at the currently open event file or similar files to understand the YAML structure
3. **Transcribe the program** - Read the dance titles from the cards, cross-referencing unclear titles with the reference file
   - **Card arrangement**: Multiple cards in a vertical stack are separate dances in the same set
   - **Medley identification**: Cards arranged horizontally (side-by-side in a row) indicate a medley
   - **Set boundaries**: Different physical stacks or groups of cards represent different sets
4. **Format properly**:
   - Sets are indicated by nested arrays (each `- -` starts a new set)
   - Medleys use the format: `title: "Medley: Dance 1, Dance 2, Dance 3"`
   - Medleys must have `medley: true` and comma-separated authors matching the order of dances
   - Optional fields: `notes`, `type` (e.g., `mixer`)
5. **Ask for help** - If titles are unclear, ask the user to clarify rather than guessing

**Example structure:**
```yaml
program:
- - title: Dance Title One
    author: Author Name
  - title: Dance Title Two
    author: Author Name
- - title: "Medley: Dance A, Dance B, Dance C"
    author: Author A, Author B, Author C
    medley: true
  - title: Dance Title Three
    author: Author Name
    notes: No walkthrough
```

**Reference file maintenance:**
- Run `npm run dance extract-dances` after adding new events to keep the reference up to date
- The reference includes a `count` field showing how often each dance has been called
