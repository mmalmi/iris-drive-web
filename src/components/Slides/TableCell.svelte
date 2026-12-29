<script lang="ts">
  /** One cell of a table: its fill and its text, which shrinks to stay inside the cell. */
  import type * as Y from 'yjs';
  import type { SlidesEditorState } from '../../lib/slides/editorState.svelte';
  import { CELL_PAD_Y, MIN_FIT, cancelFit, clearFit, fitText, scheduleFit } from '../../lib/slides/fitText';
  import RichText from './RichText.svelte';
  import TextEditor from './TextEditor.svelte';

  interface Props {
    cell: string;
    fragment: Y.XmlFragment | null;
    fill: string | null;
    color: string;
    bold: boolean;
    /** The cell's size in slide units, so its text is fitted again when that changes. */
    width: number;
    height: number;
    /** Where it sits in the grid, as a CSS grid-area: merged cells span several rows or columns. */
    area: string;
    valign: 'top' | 'middle' | 'bottom';
    editing: boolean;
    /** Picked together with other cells. */
    picked?: boolean;
    editorState?: SlidesEditorState;
    defer?: boolean;
  }
  let { cell, fragment, fill, color, bold, width, height, area, valign, editing, picked = false, editorState, defer = false }: Props = $props();

  let box: HTMLElement | undefined = $state();
  let inner: HTMLElement | undefined = $state();

  function fitBatched(): void {
    if (!box || !inner) return;
    if (!fragment) clearFit(box);
    else scheduleFit(box, inner, height - CELL_PAD_Y * 2, MIN_FIT.cell);
  }

  function fitNow(): void {
    if (!box || !inner) return;
    if (!fragment) clearFit(box);
    else fitText(box, inner, height - CELL_PAD_Y * 2, MIN_FIT.cell);
  }

  $effect(() => {
    void [width, height, bold, editing, fragment];
    const target = box;
    fitBatched();
    return () => {
      if (target) cancelFit(target);
    };
  });
</script>

<div
  class="el-cell"
  class:el-cell-editing={editing}
  class:el-cell-picked={picked}
  bind:this={box}
  data-cell={cell}
  style:grid-area={area}
  style:background={fill ?? undefined}
  style:color
  style:font-weight={bold ? 700 : undefined}
  style:justify-content={valign === 'middle' ? 'center' : valign === 'bottom' ? 'flex-end' : 'flex-start'}
>
  <div class="el-text-inner" bind:this={inner}>
    {#if fragment && editing && editorState}
      <TextEditor {fragment} {editorState} onChanged={fitNow} />
    {:else if fragment}
      <RichText {fragment} onDrawn={fitBatched} {defer} />
    {/if}
  </div>
</div>
