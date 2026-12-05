// Compatibility entry point for callers importing the scene module as
// "./scene.js" (the canonical implementation lives in "./svg-scene.js").
export * from "./svg-scene.js";
export {default} from "./svg-scene.js";
