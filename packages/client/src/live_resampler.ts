/**
 * Converts microphone floats at the device rate into 16-bit little-endian mono PCM at a fixed
 * output rate. It keeps its fractional read position between calls, so consecutive capture
 * blocks join without clicks or drift. Averaging the samples that fall into each output step
 * is a simple low-pass that keeps downsampled speech free of obvious aliasing.
 */
export class CaltraPcmResampler {
  private position = 0;
  private carry: Float32Array = new Float32Array(0);

  constructor(private readonly inputRate: number, private readonly outputRate: number) {
    if (!(inputRate > 0) || !(outputRate > 0)) throw new Error('Sample rates must be positive.');
  }

  /** Returns as many whole output samples as the buffered input allows. */
  push(input: Float32Array): Int16Array {
    const samples = new Float32Array(this.carry.length + input.length);
    samples.set(this.carry);samples.set(input, this.carry.length);
    const step = this.inputRate / this.outputRate;
    const output: number[] = [];
    let position = this.position;
    while (position + step <= samples.length) {
      const start = Math.floor(position), end = Math.max(start + 1, Math.floor(position + step));
      let sum = 0;
      for (let index = start; index < end; index++) sum += samples[index]!;
      output.push(CaltraPcmResampler.toInt16(sum / (end - start)));
      position += step;
    }
    const consumed = Math.floor(position);
    this.carry = samples.slice(consumed);
    this.position = position - consumed;
    return Int16Array.from(output);
  }

  private static toInt16(value: number): number {
    const clamped = Math.max(-1, Math.min(1, value));
    return Math.round(clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff);
  }
}
