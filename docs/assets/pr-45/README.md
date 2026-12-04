# PR #45 browser captures

Captured from PR source commit `118b6d426e8a11e8986d5612222710914a9508a9` using the real local app, a disposable local account, and Playwright Chromium 159. Desktop viewport: 1440 × 1000; mobile viewport: 390 × 844; device scale factor: 1. No AI model or external account was configured. The image background is a locally generated PNG test fixture uploaded through the actual file picker.

## Local build workaround

The unchanged PR failed to build on this macOS filesystem: the extensionless import of `HomeBackground` resolved to `homeBackground.ts` instead of `HomeBackground.tsx`. For capture only, the helper was renamed to `homeBackgroundPreference.ts`, with its two imports updated. No rendering or behavior was changed. That temporary workaround is not included in this screenshot commit.

## Observations

- Confirmed color preference persists after reload.
- Confirmed a valid local PNG loads, reset restores the mesh, and an image larger than 1 MiB produces the validation message.
- Dark mode uses the app's system-theme behavior.
- Confirmed mobile overlap: the closed control spans y=68–114 while the heading spans y=96–133.5. The expanded control also covers the heading and upper composer. Captures intentionally preserve this issue.
- These are visual/manual checks, not a replacement for the automated suite. No application source fixes are included.

## Gallery

### Default hex mesh

![Default hex mesh](01-desktop-mesh.png)

### Expanded background controls

![Expanded background controls](02-desktop-controls.png)

### Flat color (#dce9e1)

![Flat color (#dce9e1)](03-desktop-color.png)

### Local PNG background

![Local PNG background](04-desktop-image.png)

### Local PNG background in dark mode

![Local PNG background in dark mode](05-desktop-image-dark.png)

### Mobile image background

![Mobile image background](06-mobile-image.png)

### Mobile expanded controls

![Mobile expanded controls](07-mobile-controls.png)

### Mobile default mesh after reset

![Mobile default mesh after reset](08-mobile-mesh.png)

### Oversized image rejection

![Oversized image rejection](09-invalid-image.png)

### Background controls detail

![Background controls detail](10-controls-detail.png)

