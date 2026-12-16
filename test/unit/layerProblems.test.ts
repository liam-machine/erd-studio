/**
 * #439: the words for a diagram whose folder is not one of the project's
 * layers, shared by the canvas and `erd-studio doctor`.
 */
import { describe, it, expect } from 'vitest';
import { diagramLayerProblemMessage, folderCanBecomeLayer, folderNotALayerClause } from '../../src/services/layerProblems';

const TWO = { configured: ['silver', 'gold'], hasConfig: true };

describe('folderNotALayerClause', () => {
  it('says what doctor and the canvas both say, with and without layers.json', () => {
    expect(folderNotALayerClause('sales', TWO)).toBe('sales/ is not in layers.json');
    expect(folderNotALayerClause('sales', { configured: ['silver', 'gold'], hasConfig: false }))
      .toBe('sales/ is not a layer: with no layers.json only the default layers (silver, gold) open');
  });
});

describe('folderCanBecomeLayer', () => {
  it('only for a folder New Layer… would make under the same name', () => {
    expect(folderCanBecomeLayer('sales', TWO)).toBe(true);
    expect(folderCanBecomeLayer('sales_2', TWO)).toBe(true);
    // New Layer… makes ids from names: `Sales` would get a `sales/` beside it.
    expect(folderCanBecomeLayer('Sales', TWO)).toBe(false);
    expect(folderCanBecomeLayer('sales area', TWO)).toBe(false);
    // ERD Studio's own folders.
    expect(folderCanBecomeLayer('tables', TWO)).toBe(false);
    expect(folderCanBecomeLayer('templates', TWO)).toBe(false);
    // A layers.json that does not read takes no new layer.
    expect(folderCanBecomeLayer('sales', { ...TWO, configBroken: true })).toBe(false);
  });
});

describe('diagramLayerProblemMessage', () => {
  const base = { folder: 'sales', dbml: true, semanticDir: '.erd-studio', layers: TWO };

  it('names the folder and the layers, says the file is fine, and gives both ways out', () => {
    expect(diagramLayerProblemMessage(base)).toBe(
      "This diagram is in .erd-studio/sales/, and sales/ is not in layers.json (its layers are silver, gold). "
      + "Add the layer, or move the diagram into one of those layers' diagrams/ folders. The diagram's file itself is fine.",
    );
  });

  it('with no layers.json, says only the default layers open', () => {
    expect(diagramLayerProblemMessage({ ...base, layers: { configured: ['silver', 'gold'], hasConfig: false } })).toBe(
      "This diagram is in .erd-studio/sales/, and sales/ is not a layer: with no layers.json only the default layers (silver, gold) open. "
      + "Add the layer, or move the diagram into one of those layers' diagrams/ folders. The diagram's file itself is fine.",
    );
  });

  it('offers only the move for a folder that cannot be a layer', () => {
    expect(diagramLayerProblemMessage({ ...base, folder: 'Sales' })).toBe(
      "This diagram is in .erd-studio/Sales/, and Sales/ is not in layers.json (its layers are silver, gold). "
      + "Move the diagram into one of those layers' diagrams/ folders. The diagram's file itself is fine.",
    );
    expect(diagramLayerProblemMessage({ ...base, layers: { configured: ['gold'], hasConfig: true }, folder: 'tables' }))
      .toContain("Move the diagram into that layer's diagrams/ folder.");
  });

  it('for a JSON diagram, says which of its "layer" and its folder to change', () => {
    expect(diagramLayerProblemMessage({ ...base, dbml: false, folder: 'platinum', layerValue: 'diamond' })).toBe(
      "This diagram's \"layer\" is \"diamond\", and neither it nor the diagram's folder .erd-studio/platinum/ is one of the project's layers (silver, gold). "
      + "Change \"layer\" to one of them, add the layer, or move the diagram into one of those layers' folders.",
    );
  });

  it('for a broken layers.json, says to fix it instead', () => {
    const message = diagramLayerProblemMessage({ ...base, layers: { ...TWO, configBroken: true } });
    expect(message).toBe(
      'This diagram is in .erd-studio/sales/, but .erd-studio/layers.json has a mistake, so only the default layers (silver, gold) open until it is fixed. '
      + "Open layers.json and fix it. The diagram's file itself is fine.",
    );
  });
});
