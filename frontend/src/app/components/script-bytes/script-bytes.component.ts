import { DOCUMENT } from '@angular/common';
import {
  afterNextRender,
  Component,
  computed,
  DestroyRef,
  inject,
  input,
  linkedSignal,
  signal,
} from '@angular/core';

const PAGE_BYTES = 256;
const ROW_BYTES = 8;

@Component({
  selector: 'app-script-bytes',
  standalone: false,
  templateUrl: './script-bytes.component.html',
  styleUrl: './script-bytes.component.scss',
})
export class ScriptBytesComponent {
  readonly hex = input.required<string>();
  protected readonly valid = computed(() =>
    /^(?:[\da-f]{2})+$/i.test(this.hex())
  );
  protected readonly page = linkedSignal(() => {
    this.hex();
    return 0;
  });
  protected readonly pages = computed(() =>
    Math.ceil(this.hex().length / (PAGE_BYTES * 2))
  );
  private readonly rowBytes = signal(ROW_BYTES);
  protected readonly rows = computed(() =>
    scriptByteRows(this.hex(), this.page(), this.rowBytes())
  );

  constructor() {
    const document = inject(DOCUMENT);
    const destroyRef = inject(DestroyRef);
    afterNextRender(() => {
      const mobile = document.defaultView?.matchMedia('(max-width: 575.98px)');
      if (!mobile) {
        return;
      }

      const update = () => this.rowBytes.set(mobile.matches ? 4 : ROW_BYTES);
      update();
      mobile.addEventListener('change', update);
      destroyRef.onDestroy(() => mobile.removeEventListener('change', update));
    });
  }
}

export function scriptByteRows(
  source: string,
  page: number,
  rowBytes = ROW_BYTES
) {
  const start = page * PAGE_BYTES;
  const hex = source.slice(start * 2, (start + PAGE_BYTES) * 2);
  const rowPattern = new RegExp(`.{1,${rowBytes * 2}}`, 'g');
  return (hex.match(rowPattern) ?? []).map((row, index) => ({
    offset: (start + index * rowBytes)
      .toString(16)
      .toUpperCase()
      .padStart(4, '0'),
    bytes: (row.match(/../g) ?? []).map((pair) => {
      const byte = parseInt(pair, 16);
      const printable = byte >= 0x20 && byte <= 0x7e;
      return {
        hex: pair.toUpperCase(),
        ascii: printable ? String.fromCharCode(byte) : '·',
        printable,
      };
    }),
  }));
}
