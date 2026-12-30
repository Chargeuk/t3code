import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

export const nativeAgentAssetsRoot = Effect.gen(function* () {
  const path = yield* Path.Path;
  const root = yield* path.fromFileUrl(
    new URL(
      import.meta.url.endsWith(".ts") ? "../../../native-assets/" : "./native-assets/",
      import.meta.url,
    ),
  );
  // Helpers execute outside Electron and need the physical ASAR-unpacked tree.
  return root
    .split(path.sep)
    .map((part) => (part === "app.asar" || part === "server.asar" ? `${part}.unpacked` : part))
    .join(path.sep);
});
