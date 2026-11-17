import React from 'react';
import { createPortal } from 'react-dom';
import { SeriesTable, VizTooltipContainer } from '@grafana/ui';
import { TooltipData } from '../panelcfg.gen';

/**
 * Tooltip no padrão do Time series.
 * Portal no body: o react-grid-layout usa transform e “prende” position:fixed no painel,
 * o que deslocava a caixa longe do mouse.
 */
export const CustomTooltip: React.FC<{ data: TooltipData }> = ({ data }) => {
  return createPortal(
    <VizTooltipContainer position={{ x: data.xPos, y: data.yPos }} offset={{ x: 10, y: 10 }}>
      <SeriesTable
        timestamp={data.yValue}
        series={[
          {
            color: data.color,
            label: data.seriesName,
            value: data.xValue,
          },
        ]}
      />
    </VizTooltipContainer>,
    document.body
  );
};
