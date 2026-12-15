# Portability, imports, and output formats

Research snapshot dated **December 13, 2026 UTC**. The first-release workflow starts in an existing checkout and Storybook, explores variants, and lands usable native code. Eventual Claude Design coverage includes non-repo work and outputs for people who never open the app. These are research findings and open product choices.

## Findings

- **F1** — A Storybook static build, a source patch, and an editable project archive serve different users. Storybook documents a deployable static web application. That build can show a variant and run its bundled interactions. Editing native components requires source. Resuming design work elsewhere also requires any design state kept outside the repo. [Storybook publishing][S1] · [Vite static deployment][S2]
- **F2** — Export fidelity has independently testable properties including rendered appearance, runnable behavior and editable structure. HTML can retain browser behavior when dependencies remain available. PDF can preserve print appearance. Editable PPTX requires reconstructing native PowerPoint objects and accepting renderer differences. Slidev documents raster and editable modes with explicit fallbacks. [Playwright Page API][S7] · [Slidev export][S15] · [Office Open XML][S17]
- **F3** — Penpot and Sketch document structured local packages. Figma's public REST services expose file nodes and rendered outputs from authorized resources. Each gives a different basis for semantic import, vector reuse, and visual reference. The checkout's native source and Storybook relationships need separate mappings. [Penpot imports and exports][S10] · [Sketch file format][S12] · [Figma File APIs][S13]
- **F4** — Website capture can preserve a selected visual state or replay recorded browser responses. Recovery of original component source, business logic and arbitrary states is outside the fidelity established by these tools. Claude Design marketed capture at launch. Public documentation reviewed for this report does not specify a capture interchange format. [Claude Design launch][S25] · [SingleFile][S4] · [ArchiveWeb.page][S5] · [WACZ specification][S6]
- **F5** — Canva documents an asynchronous import API and supported file types, including PPTX, PDF and DOCX. Successful import establishes delivery. Object-level editability, appearance, fonts, charts and visual outcomes need destination-side tests. [Canva import formats][S18] · [Canva create import job][S19]

## Portable project options

| Option | Authoritative state | What travels | Tradeoff |
| --- | --- | --- | --- |
| O1 · Repo and patch | Git and framework source | Repo reference and revision, reviewable patch, Storybook stories and optional static preview | A checkout can recreate the landed UI. Uncommitted variant intent, comparisons, relationships and uploaded inputs survive only if recorded. Designs without a repo have no natural home in this model. |
| O2 · Repo and portable project archive | Git owns native code. The project owns external design state. | Revision and story references, candidate patches, design or inspection state, original permitted assets, run instructions, optional preview and export evidence | Preserves design work while keeping code authoritative. Reattachment must handle missing commits, changed stories, conflicting source mappings and different dependencies. |
| O3 · Standalone portable project archive | A versioned structured artifact and its assets or runnable source | Pages, element and asset identities, editable structure where representable, local assets, project sources and projected outputs | Supports one-pagers, decks, microsites and work without a checkout. Framework-code export may require explicit component mapping and can lose editable structures. |
| O4 · Referenced source without a product archive | The live project store, external design source or checkout owns current state | Industry-standard outputs and optionally a product-specific backup | Smaller interchange surface. A recipient can open exported output. Ongoing editing and revision lineage depend on the originating store or on imported approximations. |

Under [D22](README.md#what-a-fresh-checkout-should-explain), the repository carries durable design decisions alongside the implementation, stories and tests. Follow its conventions for recording rationale and rejected alternatives. Keep the full exploration history outside Git. An optional session archive lets someone resume work elsewhere with the rounds, feedback and permitted assets. For non-repo projects, a structured project artifact can be the original from which HTML, PDF and PPTX are generated.

A portable archive can carry a schema version, stable artifact IDs, file paths and digests, repo and Storybook identity where applicable, optional base and candidate diffs, source mappings, asset provenance and import/export observations. A repository reference and a dependency lockfile leave the repository and dependencies external. BagIt provides a precedent for manifests and fixity checks. Penpot demonstrates preserving linked libraries, embedding library assets, converting to basic objects, and linking matching libraries at destination. [zip.js][S3] · [BagIt RFC][S21] · [Penpot imports and exports][S10]

## Import paths and observed constraints

| Import surface | Candidate tools and evidence | What to preserve or report |
| --- | --- | --- |
| HTML or project ZIP | zip.js, BSD-3-Clause, supports streaming ZIP files. A source project may run under a framework builder. Static HTML is serveable with its referenced files. | Classify source checkout, static bundle and opaque capture separately. Preserve path hierarchy, local media, dependency manifest and external links. Report whether files are editable or runnable. Inspect file count, path normalization, duplicate entries and omitted assets before opening previews. [S1] [S2] [S3] |
| Website capture | SingleFile saves webpage snapshots as one HTML file, under AGPL-3.0. ArchiveWeb.page, also AGPL-3.0, records navigated pages for replay. WACZ documents manifests, indexes, pages and packaged web records. Playwright captures rendered states. | Distinguish visual reference from replay. Record URL, viewport, state, resources and unavailable or excluded dependencies. Review redistribution rights before including material captured behind sign-in. Test disconnected replay of paths actually recorded. [S4] [S5] [S6] [S7] |
| Penpot | Penpot is MPL-2.0. Its current export is a ZIP containing readable JSON and binary assets. It documents linked-library export choices and default format limits. | Map pages, layers, component identities, tokens, fonts and SVG or bitmap resources where represented. Report unsupported nodes and changed library bindings. Pin and test format versions. [S10] [S11] |
| Figma | The File API provides document JSON and rendering endpoints. Render endpoint URLs expire, and image fill URLs use their own lifecycle. | Materialize permitted image bytes during import where possible. Record file, node and version IDs. Separate authorized API import from user-exported SVG or PNG reference. A generic proprietary file importer is unverified in the official documentation reviewed. [S13] |
| Sketch and SVG | Sketch documents ZIP, JSON, binary assets and a versioned schema. W3C SVG defines graphics and processing modes, including scripting or external references for some modes. | Test geometry, text, gradients and clipping separately from library symbols, auto-layout and app-specific effects. Distinguish SVG image rendering from active SVG document processing. Report missing fonts and symbols. [S12] [S24] |
| DOCX, Markdown and PDF inputs | Mammoth.js, BSD-2-Clause, targets semantic DOCX-to-HTML and documents layout loss and unsanitized output. Pandoc, GPL-2.0-or-later, converts through a document model. PDF.js, Apache-2.0, offers PDF rendering and text APIs. | Offer extracted structure and rendered page references where recoverable. Preserve originals. Test reading order, pagination, embedded form semantics and OCR for scanned pages independently. [S8] [S9] [S14] |
| Decks | PptxGenJS generates PPTX. LibreOffice supports command-line format conversion and can provide an offline visual reference. OOXML packages can hold relationships, slides, masters, media and notes. | Verify actual editability in the selected import path. A PDF rendering is valuable for reference. Import tests need theme masters, notes, custom fonts, charts and relationships across layouts. [S16] [S17] [S20] |

## Output paths and tools

The candidate projects have public documentation and observable repository history. Maintainer activity and the chosen versions' transitive dependencies should be checked when selecting one for integration.

| Output | Available path | Fidelity and limits |
| --- | --- | --- |
| Native source | Export a candidate patch against a pinned repo revision and include affected stories. Use the existing framework compiler and tests to validate generated changes. | Retains actual framework and Storybook context. Needs the repo base and dependencies. A static distribution is separately useful as review evidence. [S1] [S2] |
| Runnable web bundle | Build HTML, CSS, JS and permitted local assets from a preview target, then package the full directory. Publish file-open support only for bundles designed and tested for that mode. | Bundled interactions can survive with scripts, assets and data dependencies. Browser file URLs may reject module and fetch behavior accepted by localhost. Authenticated services and live backends still require their own dependencies. [S1] [S2] |
| Single HTML or web replay | SingleFile supports fixed-page portability. WACZ and a compatible player support archived browsing replay. | Replay fidelity extends to recorded interactions and responses. It can fail for unsampled states, unsupported dynamic calls or resources outside the recorded scope. Review AGPL obligations for incorporated tooling. [S4] [S5] [S6] |
| PDF | Playwright, Apache-2.0, renders browser pages with print or screen media, optional document outline and tagged accessibility output. LibreOffice converts supported office formats and PDF.js can inspect and preview them. | Define page size, print CSS, backgrounds, fonts and asset readiness. Check links, selectable text and reading order. A tagging flag alone does not establish reading-order correctness or PDF conformance. [S7] [S14] [S20] [S23] |
| Editable PPTX | PptxGenJS, MIT, writes native objects from an explicit slide description. Slidev, MIT, also documents an editable browser-slide export mode with native shapes where supported and image fallback. | Native text, shapes, charts and notes can survive when deliberately mapped and verified. Slidev documents CSS, media and vector cases that become images, whole-slide fallback in some cases, font substitution and wrapping differences. Inspect OOXML and edit outputs in multiple receiving applications. [S15] [S16] [S17] [S22] |
| Appearance-first deck | Slidev documents image slides with per-slide notes. PNG or PDF also gives recipients a visual artifact. | Easier to match a browser render. Text and components lose native editability. Use a labeled output mode with its own acceptance test. [S15] |
| Editable document output | Pandoc can project structured documents to formats including DOCX, PPTX, HTML and PDF through available conversion paths and reference templates. | Useful when authored content already has document semantics. A web prototype's CSS and interactions generally lack equivalent editable document structures. Rendering back to PDF provides a separate appearance check. [S9] [S20] |
| Canva | Generate supported PPTX, PDF or DOCX first. Submit an asynchronous import, poll job status, and inspect the resulting design and edit link under the provider's rules. Manual upload is an optional comparison fixture and fallback. | API access is an online dependency with scopes, limits and policies. Inspect editability by selecting and changing actual text and shapes in Canva. [S18] [S19] [S28] |
| Google Slides or comparable destination | Test manual import of portable PPTX and destination rendering. Google Drive documents that native Google presentations export to PowerPoint as another boundary in the round trip. | A destination-editable deck needs a verified format conversion chain and may have new wrapping, font and grouping differences. Partner return paths and online dependencies are part of the compatibility result. [S26] |

## Preservation and rights

- **R1 · Asset provenance.** Keep originating file or URL, source version, author or owner metadata where supplied, asset hash, attribution and embedding or redistribution status. Give an explicit choice for copying bytes versus linking when permissions permit. Offline tests should show which resources fail when links are the portable representation.
- **R2 · Fonts and layout.** Record family, weights, variable axes, source and license. A renderer finding an installed font does not prove a distributed output includes it or may include it. OFL allows embedding under its terms and sets conditions for redistributed or modified font software. Commercial fonts have separate license terms. Re-run outputs with and without source fonts installed and record fallback and metric changes. [Open Font License][S27] · [Slidev export][S15]
- **R3 · Imported active or malformed content.** Preserve original bytes separately from rendered derivatives. Treat archives, documents, markup and captured pages as untrusted input. Inspect before extracting or rendering, distinguish referenced external assets from local inputs, and report omitted or downgraded active content. Conversion tooling is not itself a sanitizer. [Mammoth.js][S8] · [SVG processing modes][S24]
- **R4 · Tool and provider license boundaries.** License an integrated library or service according to how it is shipped and used. SingleFile and ArchiveWeb.page are AGPL-3.0, Penpot is MPL-2.0, Pandoc is GPL-2.0-or-later. Other candidates use BSD, MIT or Apache licenses. LibreOffice publishes MPL/LGPL licensing information and component-specific terms. An open-source converter license grants no entitlement to repackage the converted source, imagery or fonts. Review provider terms independently for partner delivery. [S4] [S5] [S8] [S9] [S11] [S16] [S23] [S28] [S31]

## Offline boundary

Local conversion and preview can work with an installed browser or runtime, local tools, input files, fonts and cached build dependencies. Reproduce this in a network-disabled environment. A portable static archive can carry the necessary distributable assets, while a source patch generally cannot. Destination services such as Canva, current Figma API retrieval, fresh remote asset imports and cloud-backed app behavior require online access. A locally saved authorized artifact may be rendered offline after its dependencies are resolved. Report offline preview, offline editability and offline rebuild independently. [S1] [S6] [S13] [S18] [S20]

## Discriminating test fixtures

Use outputs from the same revision and pin viewport, browser, font set and locale for visual comparisons. Record approved tolerances and per-element fallback. For each fixture retain separate results for appearance, semantics or editability, behavior, portability and provenance.

| ID | Fixture | Evidence that distinguishes the choices |
| --- | --- | --- |
| X01 | Existing Storybook component with a responsive container, variable font, keyboard-controlled dialog and intercepted network state | Apply a native patch to a clean clone and replay Storybook interactions. Open the same variant in a static ZIP on localhost with the network disabled. Repeat single-file opening as a separate outcome. Compare visible, keyboard and state behavior plus unresolved resources. |
| X02 | Non-repo microsite with a reusable block, external image and one licensed local font | Export a project archive and an HTML ZIP. Restore independently and edit the original block, inspect asset IDs and provenance, and rebuild. Verify separately that the HTML export runs, keeps permitted local assets and identifies a live service dependency. |
| X03 | Authorized webpage capture with a scrolled lazy-loaded image, hover menu, typed form state, iframe and response-loaded chart | Capture screenshot, single HTML and WACZ at known steps. Compare visual frames and replay only recorded interactions with networking disabled. Inspect omitted resources, same-page anchors and any residual external calls. |
| X04 | Penpot document with a shared library, Sketch document with linked symbols and Figma export or authorized node fixture | Compare imported structure against source object IDs and a rendered baseline. Exercise vector paths, clipped gradients, variable instances, masks and link resolution. Record which elements become artwork, editable layers or unresolved library references. |
| X05 | DOCX with semantic headings, a merged table, bidirectional text and floating figure, alongside born-digital and scanned PDFs | Compare extracted reading order, table cells and figure associations independently from appearance. Verify whether OCR runs only on scans where supplied and keep confidence information. Confirm a round trip preserves the original and never silently substitutes extracted text for it. |
| X06 | Deck with a master, notes, right-to-left text, native chart, CSS gradient, SVG logo and video | Produce PDF, appearance-first PPTX, editable PPTX and optional Canva or Slides import. Inspect native object types and notes, change the text or series in each intended editor, compare re-rendered pixels and font fallback, and confirm whether media played or became a still. |
| X07 | Portable archive with a missing base commit, stale story ID, external licensed asset and corrupt file | Validate manifest and checksums, restore recoverable state and issue per-item findings. Test that the result documents the absent repo and failed asset without mutating its original files. |

## Decisions to make together

- **Q1** — Which design state should travel independently of Git, and does an archive need to restore linked rather than embedded dependencies?
- **Q2** — Which PPTX or partner workflows must preserve individual editable objects, and which are satisfied by visually faithful outputs?
- **Q3** — Does website capture need fixed reference only, or do users need replay of recorded states? Which portions of an authenticated page are legitimate to retain and share?
- **Q4** — Which design file structures merit semantic import, given asset references and checkout-native variants already cover the initial workflow?

## Sources and evidence limits

Official documentation, specifications and public repositories were reviewed. Converter fidelity, archive interoperability, Google or Canva editability, runtime behavior and the specific licenses of imported assets have not been independently validated. Canva’s developer terms URL returned HTTP 403 to the public fetch, so provider-specific rights are unverified. The earlier product report documents the Claude Design export list and the standalone migration boundary separately. [Current Claude Design guide][S29] · [Standalone migration guide][S30]

[S1]: https://storybook.js.org/docs/sharing/publish-storybook
[S2]: https://vite.dev/guide/static-deploy.html
[S3]: https://github.com/gildas-lormeau/zip.js
[S4]: https://github.com/gildas-lormeau/SingleFile
[S5]: https://github.com/webrecorder/archiveweb.page
[S6]: https://specs.webrecorder.net/wacz/1.1.1/
[S7]: https://playwright.dev/docs/api/class-page
[S8]: https://github.com/mwilliamson/mammoth.js
[S9]: https://pandoc.org/MANUAL.html
[S10]: https://help.penpot.app/user-guide/export-import/export-import-files/
[S11]: https://github.com/penpot/penpot
[S12]: https://developer.sketch.com/file-format/
[S13]: https://developers.figma.com/docs/rest-api/file-endpoints/
[S14]: https://github.com/mozilla/pdf.js
[S15]: https://sli.dev/guide/exporting
[S16]: https://github.com/gitbrent/PptxGenJS
[S17]: https://ecma-international.org/publications-and-standards/standards/ecma-376/
[S18]: https://www.canva.dev/docs/apps/rest-apis/reference/design-imports/
[S19]: https://www.canva.dev/docs/apps/rest-apis/reference/design-imports/create-design-import-job/
[S20]: https://help.libreoffice.org/latest/en-US/text/shared/guide/start_parameters.html
[S21]: https://www.rfc-editor.org/rfc/rfc8493.html
[S22]: https://github.com/slidevjs/slidev
[S23]: https://github.com/microsoft/playwright/blob/main/LICENSE
[S24]: https://www.w3.org/TR/SVG2/conform.html
[S25]: https://www.anthropic.com/news/claude-design-anthropic-labs
[S26]: https://developers.google.com/workspace/drive/api/guides/ref-export-formats
[S27]: https://openfontlicense.org/open-font-license-official-text/
[S28]: https://www.canva.com/policies/developer-terms/
[S29]: https://support.claude.com/en/articles/14604416-get-started-with-claude-design
[S30]: https://support.claude.com/en/articles/17440474-move-from-standalone-claude-design-to-claude
[S31]: https://www.libreoffice.org/licenses/
