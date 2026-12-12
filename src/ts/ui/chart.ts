/* The price history chart's hover read-out: the date and lowest price under the pointer. The
   chart is rebuilt as an HTML string on every render, so this listens once on the document. */

type Point = [label: string, price: string | null, x: number, y: number | null];

function readOut(plot: HTMLElement, clientX: number): void {
  const cursor = plot.querySelector<HTMLElement>('.ph-cursor');
  if (!cursor) return;
  let points: Point[];
  try {
    points = JSON.parse(plot.dataset.pts ?? '[]') as Point[];
  } catch {
    return;
  }
  if (!points.length) return;
  const box = plot.getBoundingClientRect();
  const at = Math.min(Math.max(((clientX - box.left) / box.width) * 100, 0), 100);
  let nearest = points[0];
  for (const point of points) if (Math.abs(point[2] - at) < Math.abs(nearest[2] - at)) nearest = point;
  const [label, price, x, y] = nearest;
  cursor.hidden = false;
  cursor.style.left = `${x}%`;
  /* The read-out sits beside the line, on whichever side has room. */
  cursor.classList.toggle('flip', x > 60);
  const dot = cursor.querySelector<HTMLElement>('.ph-cursor-dot');
  if (dot) {
    dot.hidden = y === null;
    if (y !== null) dot.style.top = `${y}%`;
  }
  const value = cursor.querySelector('.ph-tip b');
  const day = cursor.querySelector('.ph-tip span');
  if (value) value.textContent = price ?? 'Out of stock';
  if (day) day.textContent = label;
}

function hide(plot: Element | null): void {
  const cursor = plot?.querySelector<HTMLElement>('.ph-cursor');
  if (cursor) cursor.hidden = true;
}

let shown: HTMLElement | null = null;

export function watchChartHover(): void {
  document.addEventListener('pointermove', event => {
    const plot = (event.target as Element | null)?.closest?.<HTMLElement>('.ph-plot') ?? null;
    if (shown && shown !== plot) hide(shown);
    shown = plot;
    if (plot) readOut(plot, event.clientX);
  }, { passive: true });
  document.addEventListener('pointerleave', () => { hide(shown); shown = null; });
  document.addEventListener('pointercancel', () => { hide(shown); shown = null; });
}
