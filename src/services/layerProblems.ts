/**
 * The words for a folder under the ERD Studio folder that is not one of the
 * project's layers (#439), shared by `erd-studio doctor`
 * (`dbmlLayerNotConfigured`) and the canvas's "This diagram's folder is not
 * one of the project's layers" screen, so the two say the same thing.
 *
 * Pure: no `vscode`, no file access (the CLI bundles it).
 */
import { isReservedLayerName } from '@erd-studio/core';

/** What the project's layers are, as a host's layer service reports them. */
export interface ProjectLayers {
  /** The ids of the layers that open, in the project's order. */
  configured: readonly string[];
  /** Whether `layers.json` exists. */
  hasConfig: boolean;
  /** Whether `layers.json` exists but does not read, so the default layers stand in for it. */
  configBroken?: boolean;
}

/**
 * Why `<folder>/` is not a layer, as a clause that ends before a full stop:
 * "sales/ is not in layers.json", or, with no layers.json, "sales/ is not a
 * layer: with no layers.json only the default layers (silver, gold) open".
 */
export function folderNotALayerClause(folder: string, layers: ProjectLayers): string {
  if (!layers.hasConfig) {
    return `${folder}/ is not a layer: with no layers.json only the default layers (${layers.configured.join(', ')}) open`;
  }
  return `${folder}/ is not in layers.json`;
}

/**
 * Whether New Layer… can make `<folder>` a layer: its name must already be a
 * layer id (lower case, starting with a letter; New Layer… makes the id from
 * the name, so `Sales/` would get a `sales/` beside it) and not one of ERD
 * Studio's own folders. A broken layers.json can't take a new layer either.
 */
export function folderCanBecomeLayer(folder: string, layers: ProjectLayers): boolean {
  return !layers.configBroken && /^[a-z][a-z0-9_-]*$/.test(folder) && !isReservedLayerName(folder);
}

/** A diagram refused because its folder is not a configured layer. */
export interface DiagramLayerProblem {
  /** The folder the diagram's layer comes from: the one above `diagrams/` for DBML, the file's own for JSON. */
  folder: string;
  /** A DBML diagram (`<folder>/diagrams/<name>.dbml`), else a JSON one (`<folder>/<name>.json`). */
  dbml: boolean;
  /** The ERD Studio folder's name as the user sees it (`.erd-studio`). */
  semanticDir: string;
  /** A JSON diagram's own `layer` value, when it has one (it is not a configured layer either). */
  layerValue?: string;
  layers: ProjectLayers;
}

/**
 * The canvas's sentences for a diagram whose folder is not one of the
 * project's layers, ending with a full stop. It names the folder and the
 * layers that do open, says the file itself is fine (DBML: nothing in it sets
 * the layer), and gives the two ways out that work.
 */
export function diagramLayerProblemMessage(problem: DiagramLayerProblem): string {
  const { folder, semanticDir, layerValue, layers, dbml } = problem;
  const list = layers.configured.join(', ');
  const at = `${semanticDir}/${folder}/`;
  if (layers.configBroken) {
    return `This diagram is in ${at}, but ${semanticDir}/layers.json has a mistake, so only the default layers (${list}) open until it is fixed. `
      + 'Open layers.json and fix it. The diagram\'s file itself is fine.';
  }
  const addable = folderCanBecomeLayer(folder, layers);
  const whose = layers.configured.length === 1 ? 'that layer\'s' : 'those layers\'';
  const move = `move the diagram into ${layers.configured.length === 1 ? '' : 'one of '}${whose} ${dbml ? 'diagrams/ folder' : 'folder'}${layers.configured.length === 1 ? '' : 's'}`;
  if (layerValue !== undefined) {
    // A JSON diagram: its own "layer" wins when it is a layer, so changing it is a fix too.
    return `This diagram's "layer" is "${layerValue}", and neither it nor the diagram's folder ${at} is one of the project's layers (${list}). `
      + `Change "layer" to one of them${addable ? ', add the layer' : ''}, or ${move}.`;
  }
  const why = layers.hasConfig
    ? `${folderNotALayerClause(folder, layers)} (its layers are ${list})`
    : folderNotALayerClause(folder, layers);
  return `This diagram is in ${at}, and ${why}. ${addable ? `Add the layer, or ${move}` : capitalise(move)}. The diagram's file itself is fine.`;
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
