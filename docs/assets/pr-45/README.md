# PR #45 browser captures

Captured from PR source commit `a16b90101bfbbc7c8c2dec49ad02b28696a2981e` using the real local app, a disposable local account, and Playwright Chromium 159. Desktop viewport: 1440 × 1000; mobile viewport: 390 × 844; device scale factor: 1. No AI model or external account was configured. The image background is a locally generated PNG test fixture uploaded through the actual file picker.

## Local build workaround

The unchanged PR failed to build on this macOS filesystem: the extensionless import of `HomeBackground` resolved to `homeBackground.ts` instead of `HomeBackground.tsx`. For capture only, the helper was renamed to `homeBackgroundPreference.ts`, with its two imports updated. No rendering or behavior was changed. That temporary workaround is not included in this screenshot commit.

## Observations

- Confirmed color preference persists after reload.
- Confirmed a valid local PNG loads, reset restores the mesh, and an image larger than 1 MiB produces the validation message.
- Dark mode uses the app's system-theme behavior.
- Mobile controls now follow the home content in normal flow, with a full-width 46px closed touch target. Opening the panel grows the page. Browser checks confirmed no heading overlap or panel overflow at 320px, 390px, and 639px widths. Desktop retains its top-right placement.
- Validation: five focused tests passed (background preferences and home prompt flow), and `pnpm lint` passed, including workspace builds. Local checks used the filename workaround above. Screenshots include the mobile layout fix; the filename collision remains a separate issue.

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

