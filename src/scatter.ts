import uPlot from 'uplot';
import {
  FALLBACK_COLOR,
  FieldType,
  formattedValueToString,
  GrafanaTheme2,
  colorManipulator,
  DashboardCursorSync,
  DataHoverClearEvent,
  DataHoverEvent,
  type AbsoluteTimeRange,
  type EventBus,
  type TimeRange,
} from '@grafana/data';
import {
  AxisPlacement,
  ScaleDirection,
  ScaleOrientation,
  VisibilityMode,
} from '@grafana/schema';
import { UPlotConfigBuilder } from '@grafana/ui';

type FacetedData = any;
type FacetSeries = any;

import { XYSeries, FieldConfig as PanelFieldConfig, PointShape } from './panelcfg.gen';

// --- Implementação do Quadtree (Reaproveitado do XYChart nativo) ---
// Esta estrutura é usada para a detecção de 'hover' (tooltip) de alta performance.
// Não foi modificada, apenas reaproveitada.

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
  sidx?: number; // Índice da Série
  didx?: number; // Índice do Dado (ponto)
}
export class Quadtree {
  root: Node;
  constructor(x: number, y: number, w: number, h: number) {
    this.root = new Node(x, y, w, h, 0);
  }
  clear() {
    this.root.clear();
  }
  add(rect: Rect) {
    this.root.add(rect);
  }
  get(x: number, y: number, w: number, h: number, fn: (rect: Rect) => void) {
    this.root.get(x, y, w, h, fn);
  }
}
class Node {
  x: number;
  y: number;
  w: number;
  h: number;
  max: number;
  nodes: Node[] = [];
  rects: Rect[] = [];
  constructor(x: number, y: number, w: number, h: number, lvl: number) {
    this.x = x;
    this.y = y;
    this.w = w;
    this.h = h;
    this.max = (lvl + 1) * 10;
  }
  clear() {
    this.nodes = [];
    this.rects = [];
  }
  add(rect: Rect) {
    if (this.nodes.length > 0) {
      this.findNode(rect).add(rect);
      return;
    }
    this.rects.push(rect);
    if (this.rects.length > this.max && this.w > 10 && this.h > 10) {
      this.split();
      let r;
      while ((r = this.rects.pop())) {
        this.findNode(r).add(r);
      }
    }
  }
  findNode(rect: Rect): Node {
    let hw = this.w / 2;
    let hh = this.h / 2;
    let hx = this.x + hw;
    let hy = this.y + hh;
    if (rect.x < hx) {
      return rect.y < hy ? this.nodes[0] : this.nodes[2];
    }
    return rect.y < hy ? this.nodes[1] : this.nodes[3];
  }
  split() {
    let hw = this.w / 2;
    let hh = this.h / 2;
    let hx = this.x + hw;
    let hy = this.y + hh;
    let lvl = this.max / 10;
    this.nodes[0] = new Node(this.x, this.y, hw, hh, lvl);
    this.nodes[1] = new Node(hx, this.y, hw, hh, lvl);
    this.nodes[2] = new Node(this.x, hy, hw, hh, lvl);
    this.nodes[3] = new Node(hx, hy, hw, hh, lvl);
  }
  get(x: number, y: number, w: number, h: number, fn: (rect: Rect) => void) {
    for (let i = 0; i < this.rects.length; i++) {
      fn(this.rects[i]);
    }
    if (this.nodes.length > 0) {
      let hw = this.w / 2;
      let hh = this.h / 2;
      let hx = this.x + hw;
      let hy = this.y + hh;
      if (x < hx) {
        if (y < hy) {
          this.nodes[0].get(x, y, w, h, fn);
        }
        if (y + h > hy) {
          this.nodes[2].get(x, y, w, h, fn);
        }
      }
      if (x + w > hx) {
        if (y < hy) {
          this.nodes[1].get(x, y, w, h, fn);
        }
        if (y + h > hy) {
          this.nodes[3].get(x, y, w, h, fn);
        }
      }
    }
  }
}
// --- Fim do Quadtree ---

interface DrawBubblesOpts {
  // Callback para alimentar o Quadtree
  each: (u: uPlot, seriesIdx: number, dataIdx: number, lft: number, top: number, wid: number, hgt: number) => void;
  disp: {
    size: { values: (u: uPlot, seriesIdx: number) => number[] };
    color: { values: (u: uPlot, seriesIdx: number) => string[] };
  };
}

/**
 * PathBuilder customizado do uPlot (forkado do nativo).
 * Contém modificações para suportar a funcionalidade do nosso plugin.
 */
/** Min selection height (px) to apply a time zoom — same idea as Grafana ZoomPlugin. */
const MIN_TIME_ZOOM_DIST = 5;
/** Hit box floor for drawn points (CSS px). */
const HOVER_PROX_CSS = 48;

/** Nearest index on the vertical time axis — same idea as Time series snapping on X. */
function nearestTimeIdx(times: ArrayLike<number>, t: number): number {
  let best = 0;
  let bestDist = Infinity;
  for (let i = 0; i < times.length; i++) {
    const v = times[i];
    if (v == null || Number.isNaN(v)) {
      continue;
    }
    const d = Math.abs(v - t);
    if (d < bestDist) {
      bestDist = d;
      best = i;
    }
  }
  return best;
}

function drawBubblesFactory(opts: DrawBubblesOpts, xySeries: XYSeries[]) {
  const drawBubbles: uPlot.Series.PathBuilder = (u: uPlot, seriesIdx: number, idx0: number, idx1: number) => {
    uPlot.orient(
      u,
      seriesIdx,
      (
        series, dataX, dataY, scaleX, scaleY, valToPosX, valToPosY,
        xOff, yOff, xDim, yDim, moveTo, lineTo, rect, arc
      ) => {
        const pxRatio = uPlot.pxRatio;
        const scatterInfo = xySeries[seriesIdx - 1];
        let d = u.data[seriesIdx] as unknown as FacetSeries;
        let showLine = scatterInfo.showLine;
        let showPoints = scatterInfo.showPoints === VisibilityMode.Always;
        let strokeWidthCss = scatterInfo.pointStrokeWidth ?? 0;
        let strokeWidthCanvas = strokeWidthCss * pxRatio;

        u.ctx.save();
        u.ctx.rect(u.bbox.left, u.bbox.top, u.bbox.width, u.bbox.height);
        u.ctx.clip();

        let pointAlpha = scatterInfo.fillOpacity / 100;
        u.ctx.fillStyle = colorManipulator.alpha(scatterInfo.color.fixed ?? FALLBACK_COLOR, pointAlpha);
        u.ctx.strokeStyle = colorManipulator.alpha(scatterInfo.color.fixed ?? FALLBACK_COLOR, 1);
        u.ctx.lineWidth = strokeWidthCanvas;

        let deg360 = 2 * Math.PI;
        let xKey = scaleX.key!;
        let yKey = scaleY.key!;
        
        // MODIFICAÇÃO (Correção): A config de 'pointSize' deve vir do campo Y.
        const customCfg = (scatterInfo.y.field.config.custom ?? {}) as PanelFieldConfig;
        const pointSize = customCfg.pointSize;
        let maxSize = (pointSize?.max ?? pointSize?.fixed ?? 5) * pxRatio;

        // Otimização de renderização (reaproveitada)
        let filtLft = u.posToVal(-maxSize / 2, xKey);
        let filtRgt = u.posToVal(u.bbox.width / pxRatio + maxSize / 2, xKey);
        let filtBtm = u.posToVal(u.bbox.height / pxRatio + maxSize / 2, yKey);
        let filtTop = u.posToVal(-maxSize / 2, yKey);

        let sizes = opts.disp.size.values(u, seriesIdx);
        let isSquare = scatterInfo.pointShape === PointShape.Square;
        let linePath: Path2D | null = showLine ? new Path2D() : null;

        for (let i = 0; i < d[0].length; i++) {
          let xVal = d[0][i];
          let yVal = d[1][i];

          if (xVal >= filtLft && xVal <= filtRgt && yVal >= filtBtm && yVal <= filtTop) {
            let size = Math.round(sizes[i] * pxRatio);
            let cx = valToPosX(xVal, scaleX, xDim, xOff);
            let cy = valToPosY(yVal, scaleY, yDim, yOff);

            if (showLine) {
              linePath!.lineTo(cx, cy);
            }

            if (showPoints) {
              if (isSquare) {
                let x = Math.round(cx - size / 2);
                let y = Math.round(cy - size / 2);
                if (pointAlpha > 0) {
                  u.ctx.fillRect(x, y, size, size);
                }
                if (strokeWidthCanvas > 0) {
                  u.ctx.strokeRect(x, y, size, size);
                }
              } else {
                u.ctx.beginPath();
                u.ctx.arc(cx, cy, size / 2, 0, deg360);
                if (pointAlpha > 0) {
                  u.ctx.fill();
                }
                if (strokeWidthCanvas > 0) {
                  u.ctx.stroke();
                }
              }
            }
            
            // Hit box mínimo generoso (não só o ponto desenhado) — tooltip mais sensível.
            const hit = Math.max(size + strokeWidthCanvas, HOVER_PROX_CSS * pxRatio);
            opts.each(u, seriesIdx, i, cx - hit / 2, cy - hit / 2, hit, hit);
          }
        }

        if (showLine) {
          u.ctx.strokeStyle = scatterInfo.color.fixed!;
          u.ctx.lineWidth = scatterInfo.lineWidth * pxRatio;
          const { lineStyle } = scatterInfo;
          if (lineStyle && lineStyle.fill !== 'solid') {
            if (lineStyle.fill === 'dot') {
              u.ctx.lineCap = 'round';
            }
            u.ctx.setLineDash(lineStyle.dash ?? [10, 10]);
          }
          u.ctx.stroke(linePath!);
        }

        u.ctx.restore();
      }
    );
    return null;
  };
  return drawBubbles;
}

/** Dashboard shared crosshair / tooltip (Graph tooltip). */
export interface PrepConfigSync {
  mode: DashboardCursorSync;
  eventsScope: string;
  eventBus: EventBus;
}

/**
 * Prepara a config do uPlot. Esta é a função "coração" do motor de renderização.
 * Ela é um "fork" do `scatter.ts` nativo, com modificações para
 * ligar-se aos componentes React (Tooltip, Legenda) e suportar
 * a configuração independente dos eixos X e Y.
 */

export const prepConfig = (
  xySeries: XYSeries[],
  theme: GrafanaTheme2,
  // ADIÇÃO: Callback para passar a instância do uPlot para o React
  onChartInstance: (u: uPlot | null) => void,
  // ADIÇÃO: Callback para passar dados do tooltip para o React
  onTooltip: (data: any | null) => void,
  /** Dashboard time picker — locks the vertical time axis (same idea as native Time series). */
  timeRange?: TimeRange,
  /** Updates the dashboard time picker when the user drags on the time axis. */
  onChangeTimeRange?: (range: AbsoluteTimeRange) => void,
  /** Shared crosshair/tooltip do dashboard (como Time series). */
  sync?: PrepConfigSync
) => {
  if (xySeries.length === 0) {
    return { builder: null, data: [] };
  }

  // --- Variáveis de estado para o Quadtree/Tooltip ---
  let qt: Quadtree;
  // Snap pelo tempo (Y), como o Time series no eixo X — tooltip em qualquer lugar da faixa.
  let hoverIdxs: Array<number | null> = [];
  let hoverActive = -1;
  let lastCursorLeft = -1;
  let lastCursorTop = -1;
  // setCursor no init/resize cria fantasma — só arma com mousemove real (capture).
  let pointerOverPlot = false;
  // Shared tooltip: setCursor viaSync no boot abre caixa em todos os painéis — libera após settle.
  let syncReady = false;
  const syncMode = sync?.mode ?? DashboardCursorSync.Off;
  const syncEnabled = syncMode !== DashboardCursorSync.Off;

  // Time lives on the vertical scale (unit key, default 'y') — not uPlot's 'x'.
  const timeField = xySeries.find((s) => s.y.field.type === FieldType.time)?.y.field;
  const timeScaleKey = timeField ? (timeField.config.unit ?? 'y') : null;

  type SeriesDataTuple = [number[], number[], number[], string[]];

  const recomputeHover = (u: uPlot) => {
    hoverIdxs = xySeries.map(() => null);
    hoverActive = -1;
    if (!timeScaleKey || u.cursor.left == null || u.cursor.top == null) {
      return;
    }
    const t = u.posToVal(u.cursor.top, timeScaleKey);
    const xCursor = u.posToVal(u.cursor.left, 'x');
    if (!Number.isFinite(t) || !Number.isFinite(xCursor)) {
      return;
    }

    let bestXDist = Infinity;
    const candidates: Array<{ si: number; didx: number; xVal: number }> = [];

    for (let si = 0; si < xySeries.length; si++) {
      const uPlotIdx = si + 1;
      if (u.series[uPlotIdx]?.show === false) {
        continue;
      }
      const data = (u.data as unknown as [null, ...SeriesDataTuple[]])[uPlotIdx];
      if (!data?.[0]?.length || !data[1]?.length) {
        continue;
      }
      const didx = nearestTimeIdx(data[1], t);
      const xVal = data[0][didx];
      if (xVal == null || Number.isNaN(xVal)) {
        continue;
      }
      candidates.push({ si, didx, xVal });
      const dx = Math.abs(xVal - xCursor);
      if (dx < bestXDist) {
        bestXDist = dx;
        hoverActive = si;
      }
    }

    if (candidates.length === 0) {
      return;
    }
    // Single: série mais próxima em X (métrica), como Time series single.
    const active = candidates.find((c) => c.si === hoverActive) ?? candidates[0];
    hoverActive = active.si;
    hoverIdxs[active.si] = active.didx;
  };

  // Cria o desenhador de bolhas
  let drawBubbles = drawBubblesFactory(
    {
      disp: {
        size: { values: (u, seriesIdx) => u.data[seriesIdx][2] as any },
        color: { values: (u, seriesIdx) => u.data[seriesIdx][3] as any },
      },
      // ADIÇÃO: 'each' é o 'link' que alimenta o Quadtree
      each: (u, seriesIdx, dataIdx, lft, top, wid, hgt) => {
        qt.add({ x: lft, y: top, w: wid, h: hgt, sidx: seriesIdx, didx: dataIdx });
      },
    },
    xySeries
  );

  const builder = new UPlotConfigBuilder();
  builder.setMode(2);

  // Como no Time series: seleção não faz zoom local (setScale); atualiza o time picker.
  // Tempo está no eixo vertical → arraste em Y (faixa horizontal), não em X.
  // Shared tooltip/crosshair: sync uPlot no eixo de tempo (Y) + EventBus para Time series.
  builder.setCursor({
    drag: {
      setScale: false,
      x: !timeScaleKey,
      y: Boolean(timeScaleKey),
    },
    sync: syncEnabled && timeScaleKey
      ? {
          key: sync!.eventsScope,
          // Tempo no Y — VTS↔VTS. VTS↔TS usa EventBus (eixo diferente).
          scales: [null as unknown as string, timeScaleKey],
        }
      : {
          key: null as unknown as string,
          filters: {
            pub: () => false,
            sub: () => false,
          },
        },
    // Snap pelo tempo vertical — tooltip em qualquer X da faixa (como Time series).
    dataIdx: (u, seriesIdx) => {
      if (u.cursor.left == null || u.cursor.top == null) {
        return null;
      }
      if (u.cursor.left !== lastCursorLeft || u.cursor.top !== lastCursorTop) {
        lastCursorLeft = u.cursor.left;
        lastCursorTop = u.cursor.top;
        recomputeHover(u);
      }
      const si = seriesIdx - 1;
      return si >= 0 ? hoverIdxs[si] ?? null : null;
    },
    focus: { prox: 1e3 },
    bind: {
      dblclick: (u) => () => {
        if (!onChangeTimeRange || !timeScaleKey) {
          return null;
        }
        const scale = u.scales[timeScaleKey];
        if (scale?.min == null || scale?.max == null) {
          return null;
        }
        const pad = (scale.max - scale.min) / 2;
        onChangeTimeRange({ from: scale.min - pad, to: scale.max + pad });
        return null;
      },
    },
  });

  // --- Hooks do Ciclo de Vida do uPlot ---

  // Arraste no eixo de tempo → atualiza o time picker do dashboard (como Time series).
  if (onChangeTimeRange && timeScaleKey) {
    builder.addHook('setSelect', (u) => {
      if (u.select.height >= MIN_TIME_ZOOM_DIST) {
        const tTop = u.posToVal(u.select.top, timeScaleKey);
        const tBottom = u.posToVal(u.select.top + u.select.height, timeScaleKey);
        const from = Math.min(tTop, tBottom);
        const to = Math.max(tTop, tBottom);
        if (Number.isFinite(from) && Number.isFinite(to) && from !== to) {
          onChangeTimeRange({ from, to });
        }
      }
      u.setSelect({ left: 0, width: 0, top: 0, height: 0 }, false);
    });
  }

  builder.addHook('setCursor', (u) => {
    // cursor.event == null → veio de sync (uPlot ou EventBus), não do mouse local.
    const viaSync = u.cursor.event == null;
    const showSyncedTooltip = viaSync && syncMode === DashboardCursorSync.Tooltip && syncReady;
    const active = pointerOverPlot || (viaSync && syncEnabled && syncReady);

    if (!active || u.cursor.left == null || u.cursor.top == null || u.cursor.left < 0 || u.cursor.top < 0) {
      onTooltip(null);
      return;
    }

    recomputeHover(u);

    if (hoverActive < 0) {
      onTooltip(null);
      return;
    }

    const sidx = hoverActive + 1;
    const didx = hoverIdxs[hoverActive];
    const series = xySeries[hoverActive];
    const data = (u.data as unknown as [null, ...SeriesDataTuple[]])[sidx];
    if (!series || !data || didx == null) {
      onTooltip(null);
      return;
    }

    const xVal = data[0][didx];
    const yVal = data[1][didx];

    // Publica tempo para painéis Time series (EventBusPlugin escuta eventos sem tag uplot).
    if (pointerOverPlot && !viaSync && syncEnabled && sync?.eventBus && Number.isFinite(yVal)) {
      sync.eventBus.publish(
        new DataHoverEvent({
          point: { time: yVal },
        })
      );
    }

    // Shared crosshair: só crosshair; Shared tooltip: também a caixa.
    if (!pointerOverPlot && !showSyncedTooltip) {
      onTooltip(null);
      return;
    }

    const xDisp = series.x.field.display ? series.x.field.display(xVal) : { text: String(xVal) };
    const yDisp = series.y.field.display ? series.y.field.display(yVal) : { text: String(yVal) };

    const evt = u.cursor.event as MouseEvent | undefined;
    const overRect = u.over.getBoundingClientRect();
    const xPos = evt && Number.isFinite(evt.clientX) ? evt.clientX : overRect.left + (u.cursor.left ?? 0);
    const yPos = evt && Number.isFinite(evt.clientY) ? evt.clientY : overRect.top + (u.cursor.top ?? 0);

    onTooltip({
      seriesName: series.name,
      xValue: formattedValueToString(xDisp),
      yValue: formattedValueToString(yDisp),
      color: series.color.fixed ?? FALLBACK_COLOR,
      xPos,
      yPos,
    });
  });

  builder.addHook('init', (u, r) => {
    onChartInstance(u);
    u.over.style.overflow = 'hidden';
    qt = new Quadtree(0, 0, u.width, u.height);
    syncReady = false;
    pointerOverPlot = false;
    onTooltip(null);
    // Evita cursor residual do boot com Shared tooltip.
    u.setCursor({ left: -10, top: -10 }, false);
    const readyTimer = window.setTimeout(() => {
      syncReady = true;
    }, 400);

    const onMove = () => {
      pointerOverPlot = true;
    };
    const onLeave = () => {
      pointerOverPlot = false;
      hoverActive = -1;
      hoverIdxs = xySeries.map(() => null);
      lastCursorLeft = -1;
      lastCursorTop = -1;
      onTooltip(null);
      if (syncEnabled && sync?.eventBus) {
        sync.eventBus.publish(new DataHoverClearEvent());
      }
    };
    u.over.addEventListener('mousemove', onMove, true);
    u.over.addEventListener('mouseleave', onLeave);

    const unsubs: Array<{ unsubscribe: () => void }> = [];
    if (syncEnabled && sync?.eventBus && timeScaleKey) {
      unsubs.push(
        sync.eventBus.getStream(DataHoverEvent).subscribe({
          next: (evt) => {
            if (evt.origin === sync.eventBus || !syncReady) {
              return;
            }
            const time = evt.payload?.point?.time;
            if (time == null || !Number.isFinite(time)) {
              return;
            }
            const top = u.valToPos(time, timeScaleKey);
            if (!Number.isFinite(top)) {
              return;
            }
            // Alinha no meio do plot em X; o snap escolhe a série pelo tempo.
            const left = u.rect.width / 2;
            u.setCursor({ left, top });
          },
        })
      );
      unsubs.push(
        sync.eventBus.getStream(DataHoverClearEvent).subscribe({
          next: (evt) => {
            if (evt.origin === sync.eventBus) {
              return;
            }
            pointerOverPlot = false;
            onTooltip(null);
            u.setCursor({ left: -10, top: -10 });
          },
        })
      );
    }

    (u as any).__vtsTooltipCleanup = () => {
      window.clearTimeout(readyTimer);
      syncReady = false;
      u.over.removeEventListener('mousemove', onMove, true);
      u.over.removeEventListener('mouseleave', onLeave);
      unsubs.forEach((s) => s.unsubscribe());
    };
  });

  builder.addHook('destroy', (u) => {
    pointerOverPlot = false;
    syncReady = false;
    onTooltip(null);
    (u as any).__vtsTooltipCleanup?.();
    onChartInstance(null);
  });

  // 'drawClear' limpa o Quadtree (reaproveitado)
  builder.addHook('drawClear', (u) => {
    qt.clear();
    u.series.forEach((s, i) => {
      if (i > 0) {
        (s as any)._paths = null;
      }
    });
  });

  // ===================================================================
  // --- INÍCIO DA ARQUITETURA DE EIXOS MODIFICADA ---
  // ===================================================================

  // --- Eixo X (Horizontal) ---
  // MODIFICAÇÃO: Configurado *uma vez*, fora do loop.
  // Lê a configuração do *primeiro* campo X. Overrides funcionam.
  let xField = xySeries[0].x.field;
  let config = xField.config;
  let customConfig = (config.custom ?? {}) as PanelFieldConfig;
  let scaleDistr = customConfig?.scaleDistribution;
  
  builder.addScale({
    scaleKey: 'x',
    orientation: ScaleOrientation.Horizontal,
    direction: ScaleDirection.Right,
    auto: true,
    distribution: scaleDistr?.type,
    log: scaleDistr?.log,
    linearThreshold: scaleDistr?.linearThreshold,
    min: config.min,
    max: config.max, 
    softMin: customConfig?.axisSoftMin,
    softMax: customConfig?.axisSoftMax,
    centeredZero: customConfig?.axisCenteredZero,
    decimals: config.decimals,
  });
  
  // MODIFICAÇÃO: Label do Eixo X é '' por padrão,
  // pois no nosso caso N:1, o eixo X não tem um label único.
  let xAxisLabel = customConfig.axisLabel ?? '';

  // Left/Right/Hidden movem só o tempo (eixo vertical).
  // As métricas ficam embaixo. Se o placement cair neste eixo, os números
  // sobem para o lado e o tempo vai para a base.
  builder.addAxis({
    scaleKey: 'x',
    theme,
    placement: AxisPlacement.Bottom,
    show: true,
    grid: { show: customConfig?.axisGridShow },
    border: { show: customConfig?.axisBorderShow },
    size: customConfig?.axisWidth,
    label: xAxisLabel,
    formatValue: (v, decimals) => formattedValueToString(xField.display!(v, decimals)),
  });

  // --- Adiciona as Séries e Eixos Y ---
  xySeries.forEach((s, si) => {
    const lineColor = s.color.fixed;
    const pointColor = s.color.fixed;

    // --- LÓGICA DO EIXO Y (DENTRO DO LOOP) ---
    // MODIFICAÇÃO: A lógica do Eixo Y foi movida para *dentro* do loop.
    // Isso permite que cada série (ou grupos de séries) tenha
    // seu próprio eixo Y e escala, com base na sua 'unit'.
    
    let yField = s.y.field;
    let yIsTime = yField.type === FieldType.time;
    let yFieldConfig = yField.config;
    let yCustomConfig = (yFieldConfig.custom ?? {}) as PanelFieldConfig;
    let yScaleDistr = yCustomConfig?.scaleDistribution;

    // A 'scaleKey' é baseada na 'unit', permitindo múltiplos eixos Y.
    let yScaleKey = yFieldConfig.unit ?? 'y';

    // Eixo de tempo vertical: min/max do time picker do dashboard (não auto-fit nos pontos).
    const timeMin = yIsTime && timeRange ? timeRange.from.valueOf() : undefined;
    const timeMax = yIsTime && timeRange ? timeRange.to.valueOf() : undefined;
    
    builder.addScale({
      scaleKey: yScaleKey,
      isTime: yIsTime,
      auto: !(yIsTime && timeRange),
      orientation: ScaleOrientation.Vertical,
      direction: ScaleDirection.Up,
      distribution: yScaleDistr?.type,
      log: yScaleDistr?.log,
      linearThreshold: yScaleDistr?.linearThreshold,
      min: yIsTime ? timeMin : yFieldConfig.min,
      max: yIsTime ? timeMax : yFieldConfig.max,
      softMin: yCustomConfig?.axisSoftMin,
      softMax: yCustomConfig?.axisSoftMax,
      centeredZero: yCustomConfig?.axisCenteredZero,
      decimals: yFieldConfig.decimals,
      range:
        yIsTime && timeRange
          ? () => [timeRange.from.valueOf(), timeRange.to.valueOf()]
          : undefined,
    });
    
    // O label do Eixo Y é lido do campo Y
    let yAxisLabel = yCustomConfig.axisLabel ?? (yField.state?.displayName ?? yField.name);
    const timePlacement =
      yCustomConfig?.axisPlacement === AxisPlacement.Right
        ? AxisPlacement.Right
        : yCustomConfig?.axisPlacement === AxisPlacement.Hidden
          ? AxisPlacement.Hidden
          : AxisPlacement.Left;

    builder.addAxis({
      scaleKey: yScaleKey,
      isTime: yIsTime,
      placement: timePlacement,
      show: timePlacement !== AxisPlacement.Hidden,
      grid: { show: yCustomConfig?.axisGridShow },
      border: { show: yCustomConfig?.axisBorderShow },
      theme,
      label: yAxisLabel,
      formatValue: yIsTime ? undefined : (v, decimals) => formattedValueToString(yField.display!(v, decimals)),
    });

    builder.addSeries({
      // 'facets' usa a 'yScaleKey' para linkar a série ao seu eixo Y
      facets: [ { scale: 'x', auto: true }, { scale: yScaleKey, auto: true } ],
      pathBuilder: drawBubbles, 
      theme, 
      scaleKey: yScaleKey,
      lineColor: colorManipulator.alpha(lineColor ?? '#ffff', 1),
      fillColor: colorManipulator.alpha(pointColor ?? '#ffff', 0.5),
      show: !s.x.field.state?.hideFrom?.viz,
      
      value: (u, rawValue, seriesIdx, idx) => {
        if (idx == null) { return ''; }
        const xValues = u.data[seriesIdx][0] as any;
        const yValues = u.data[seriesIdx][1] as any;
        return `X: ${xValues[idx]?.toFixed(2)}, Y: ${yValues[idx]?.toFixed(2)}`;
      },
    });
  });

  // ===================================================================
  // --- FIM DA ARQUITETURA DE EIXOS MODIFICADA ---
  // ===================================================================

  // --- Processamento Final dos Dados (Reaproveitado) ---
  const getGlobalRanges = (xySeries: XYSeries[]) => {
    const ranges = { size: { min: Infinity, max: -Infinity } };
    xySeries.forEach((series) => {
      if (series.size.field != null) {
        let range = ranges.size;
        const vals = series.size.field.values;
        for (let i = 0; i < vals.length; i++) {
          const v = vals[i];
          if (v != null) {
            if (v < range.min) { range.min = v; }
            if (v > range.max) { range.max = v; }
          }
        }
      }
    });
    return ranges;
  };

  const data: FacetedData = [
    null, 
    ...xySeries.map((s, idx) => {
      const { size: sizeRange } = getGlobalRanges([s]);
      let len = s.x.field.values.length;
      let diams: number[];

      if (s.size.field != null) {
        // MODIFICAÇÃO (Correção): 'pointSize' lido do campo Y.
        const customCfg = (s.y.field.config.custom ?? {}) as PanelFieldConfig;
        let { min, max } = customCfg.pointSize ?? {};
        let minPx = (min ?? 1) ** 2; 
        let maxPx = (max ?? 10) ** 2; 
        let pxRange = maxPx - minPx;
        
        let vals = s.size.field.values;
        let minVal = sizeRange.min;
        let maxVal = sizeRange.max;
        let valRange = maxVal - minVal;
        
        diams = Array(len);
        for (let i = 0; i < vals.length; i++) {
          let val = vals[i];
          let valPct = (val - minVal) / valRange;
          let pxArea = minPx + valPct * pxRange;
          diams[i] = pxArea ** 0.5;
        }
      } else {
        diams = Array(len).fill(s.size.fixed ?? 5);
      }
      
      return [
        s.x.field.values,
        s.y.field.values,
        diams,
        Array(len).fill(s.color.fixed!)
      ];
    }),
  ];

  return { builder, data };
};
