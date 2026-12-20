import { expect, it, vi } from 'vitest';
import { CameraZoomControl } from '../src/camera/zoom.js';

function camera() {
  let zoom = 1;
  const applyConstraints = vi.fn(async (constraints: { advanced: [{zoom: number}] } | { zoom: { exact: number } }) => {
    zoom = 'advanced' in constraints ? constraints.advanced[0].zoom : constraints.zoom.exact;
  });
  const track = {
    getCapabilities: () => ({ zoom: { min: 0.5, max: 3, step: 0.25 } }),
    getSettings: () => ({ zoom }),
    applyConstraints,
  } as unknown as MediaStreamTrack;
  return { track, applyConstraints };
}

it('uses native wide and telephoto ranges before cropping the residual magnification', async () => {
  const { track, applyConstraints } = camera();
  const control = new CameraZoomControl(track, true, vi.fn());
  expect(control.state).toEqual({ value: 1, min: 0.5, max: 4 });
  control.set(0.5);
  await Promise.resolve();
  await Promise.resolve();
  expect(track.getSettings().zoom).toBe(0.5);
  expect(control.crop).toBe(1);
  control.set(2.1);
  await vi.waitFor(() => expect(control.crop).toBeCloseTo(1.05));
  expect(track.getSettings().zoom).toBe(2);
  control.set(10);
  await vi.waitFor(() => expect(control.crop).toBeCloseTo(4 / 3));
  expect(applyConstraints).toHaveBeenLastCalledWith({ advanced: [{ zoom: 3 }] });
});

it.each(['ignored', 'rejected'])('can zoom back from 4× through a %s adjustment at 2.7× to 1× and 0.5×', async mode => {
  const { track, applyConstraints } = camera();
  track.getCapabilities = () => ({ zoom: { min: 0.5, max: 4, step: 0.1 } } as MediaTrackCapabilities);
  const control = new CameraZoomControl(track, true, vi.fn());
  control.set(2.7);
  await vi.waitFor(() => expect(control.crop).toBe(1));
  expect(track.getSettings().zoom).toBe(2.7);
  if (mode === 'ignored') applyConstraints.mockResolvedValueOnce(undefined);
  else applyConstraints.mockRejectedValueOnce(new DOMException('Busy', 'AbortError'));
  control.set(4);
  await Promise.resolve();
  await Promise.resolve();
  expect(control.crop).toBeCloseTo(4 / 2.7);
  expect(control.state).toEqual({ value: 4, min: 0.5, max: 4 });
  applyConstraints.mockResolvedValueOnce(undefined);
  control.set(1);
  await vi.waitFor(() => expect(track.getSettings().zoom).toBe(1));
  expect(applyConstraints).toHaveBeenLastCalledWith({ zoom: { exact: 1 } });
  control.set(0.5);
  await vi.waitFor(() => expect(track.getSettings().zoom).toBe(0.5));
  expect(control.state?.value).toBe(0.5);
});

it.each(['ignored', 'denied'])('falls back to digital zoom when camera constraints are %s', async mode => {
  const { track, applyConstraints } = camera();
  if (mode === 'ignored') applyConstraints.mockResolvedValue(undefined);
  else applyConstraints.mockRejectedValue(new DOMException('Denied', 'NotAllowedError'));
  const control = new CameraZoomControl(track, true, vi.fn());
  control.set(0.5);
  await vi.waitFor(() => expect(control.state).toEqual({ value: 1, min: 0.5, max: 4 }));
  control.set(2);
  expect(control.crop).toBe(2);
  expect(track.getSettings().zoom).toBe(1);
});

it('coalesces rapid gestures and discards late updates from a released camera', async () => {
  const { track, applyConstraints } = camera();
  const publish = vi.fn();
  const control = new CameraZoomControl(track, true, publish);
  control.set(2);
  control.set(1.5);
  control.set(1);
  expect(applyConstraints).toHaveBeenCalledOnce();
  await vi.waitFor(() => expect(applyConstraints).toHaveBeenNthCalledWith(2, { advanced: [{ zoom: 1 }] }));
  control.stop();
  publish.mockClear();
  await Promise.resolve();
  control.set(3);
  expect(publish).not.toHaveBeenCalled();
  expect(applyConstraints).toHaveBeenCalledTimes(2);
});

it('never offers an unsupported crop when canvas capture is absent', async () => {
  const { track } = camera();
  const control = new CameraZoomControl(track, false, vi.fn());
  control.set(9);
  await Promise.resolve();
  expect(control.state).toEqual({ min: 0.5, max: 3, value: 3 });
  expect(control.crop).toBe(1);
  expect(new CameraZoomControl({} as MediaStreamTrack, false, vi.fn()).state).toBeUndefined();
});
