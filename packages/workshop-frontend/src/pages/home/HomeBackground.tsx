import { useEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { Button, Switch } from "@cloudflare/kumo";
import { Palette } from "@phosphor-icons/react";
import MeshBackground from "../../components/MeshBackground";
import {
  DEFAULT_HOME_BACKGROUND,
  MAX_BACKGROUND_IMAGE_BYTES,
  homeBackgroundStorageKey,
  parseHomeBackground,
  readHomeBackground,
  showsHomeContentPanel,
  type HomeBackground as Background,
} from "./homeBackgroundPreference";

export const HomeBackground = ({ userId, children }: { userId?: string; children: ReactNode }) => {
  const [background, setBackground] = useState(() => readHomeBackground(userId));
  const [error, setError] = useState("");
  const uploadVersion = useRef(0);
  useEffect(() => () => { uploadVersion.current++; }, []);

  const save = (next: Background) => {
    setBackground(next);
    setError("");
    if (!userId) return;
    try {
      localStorage.setItem(homeBackgroundStorageKey(userId), JSON.stringify(next));
    } catch {
      setError("The background changed, but this browser could not save it.");
    }
  };

  const upload = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    const version = ++uploadVersion.current;
    if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) ||
        file.size > MAX_BACKGROUND_IMAGE_BYTES) {
      setError("Choose a PNG, JPEG, or WebP image no larger than 1 MB.");
      return;
    }
    const reader = new FileReader();
    reader.addEventListener("error", () => {
      if (version === uploadVersion.current) setError("The image could not be read.");
    }, { once: true });
    reader.addEventListener("load", () => {
      if (version !== uploadVersion.current) return;
      const next = parseHomeBackground({ mode: "image", image: reader.result, showPanel: background.showPanel });
      if (next.mode !== "image") {
        setError("The image format is not supported.");
        return;
      }
      // Decode before replacing the existing background, so corrupt files do not get saved.
      const image = new Image();
      image.addEventListener("load", () => {
        if (version === uploadVersion.current) save(next);
      }, { once: true });
      image.addEventListener("error", () => {
        if (version === uploadVersion.current) setError("The image could not be opened.");
      }, { once: true });
      image.src = next.image;
    }, { once: true });
    reader.readAsDataURL(file);
  };

  return (
    <>
      {background.mode === "plain" ? (
        <div aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden bg-white dark:bg-black" />
      ) : background.mode === "mesh" ? (
        <div aria-hidden="true"
          className="pointer-events-none absolute inset-0 -z-10 overflow-hidden bg-kumo-base">
          <MeshBackground />
        </div>
      ) : (
        <div aria-hidden="true" className="pointer-events-none absolute inset-0 -z-10 overflow-hidden"
          style={background.mode === "color" ? { backgroundColor: background.color } : undefined}>
          {background.mode === "image" && (
            <img src={background.image} alt="" className="h-full w-full object-cover" />
          )}
        </div>
      )}
      {/* Keep the composer mounted when switching the surrounding surface. */}
      <div className={showsHomeContentPanel(background) ? "w-full max-w-2xl rounded-xl bg-kumo-base p-4 sm:p-6" : "contents"}>
        {children}
      </div>
      <details className="group absolute right-4 top-3 z-10 text-sm text-kumo-default">
        <summary title="Customize background"
          className="flex h-8 w-8 cursor-pointer list-none items-center justify-center rounded-md border border-kumo-line bg-kumo-base text-kumo-subtle shadow-sm transition-colors hover:bg-kumo-tint hover:text-kumo-default group-open:text-kumo-default [&::-webkit-details-marker]:hidden">
          <Palette size={16} aria-hidden="true" />
          <span className="sr-only">Customize background</span>
        </summary>
        <div className="absolute right-0 mt-2 flex w-72 max-w-[calc(100vw-2rem)] min-w-0 flex-col gap-3 rounded-lg border border-kumo-line bg-kumo-base p-3 shadow-sm">
          <p className="text-xs text-kumo-subtle">Saved for your account in this browser. Images stay on this device.</p>
          <Switch label="Show content panel" checked={showsHomeContentPanel(background)}
            onCheckedChange={(showPanel) => {
              uploadVersion.current++;
              save({ ...background, showPanel });
            }} />
          <p className="text-xs text-kumo-subtle">Turn on a solid surface behind the content for busy backgrounds.</p>
          {/* Native color and file controls retain the platform's accessible picker behavior. */}
          <label className="flex items-center gap-2">
            Flat color
            <input type="color" aria-label="Background color"
              value={background.mode === "color" ? background.color : "#edf3ef"}
              onChange={(event) => {
                uploadVersion.current++;
                save({ mode: "color", color: event.target.value, showPanel: background.showPanel });
              }} />
          </label>
          <label className="flex flex-col gap-1">
            Image (PNG, JPEG, WebP; up to 1 MB)
            <input type="file" className="w-full min-w-0" accept="image/png,image/jpeg,image/webp" onChange={upload} />
          </label>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" onClick={() => {
              uploadVersion.current++;
              save({ mode: "mesh", showPanel: background.showPanel });
            }}>
              Hex grid
            </Button>
            <Button size="sm" onClick={() => { uploadVersion.current++; save(DEFAULT_HOME_BACKGROUND); }}>
              Restore default
            </Button>
          </div>
          <p className="text-xs text-kumo-subtle">The default is flat white in light mode and flat black in dark mode.</p>
          <p role="status" className="text-xs text-kumo-subtle">{error}</p>
        </div>
      </details>
    </>
  );
};
