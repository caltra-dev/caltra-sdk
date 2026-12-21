// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { LivePosition, type LivePoint } from "../src/ui/live_position.js";

const pointer = { pointerId: 1, isPrimary: true, clientX: 280, clientY: 50, button: 0 };

function renderCamera(children: ReactNode) {
  function Call() {
    const [position, setPosition] = useState<LivePoint>();
    return <LivePosition video selected={position} onSnap={setPosition}>{children}</LivePosition>;
  }
  render(<Call/>);
  const camera = screen.getByRole("group");
  vi.spyOn(camera.parentElement!, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 30, 400, 320));
  vi.spyOn(camera, "getBoundingClientRect").mockReturnValue(new DOMRect(260, 30, 160, 112));
  Object.assign(camera, {
    setPointerCapture: vi.fn(),
    hasPointerCapture: vi.fn(() => true),
    releasePointerCapture: vi.fn(),
  });
  return camera;
}

afterEach(cleanup);

it("follows the pointer inside the camera region and snaps to the nearest grid position", () => {
  const camera = renderCamera(<video />);
  expect(camera.style.left).toBe("100%");
  expect(camera.style.top).toBe("0%");

  fireEvent.pointerDown(camera, pointer);
  fireEvent.pointerMove(camera, { ...pointer, clientX: -50, clientY: 1000 });
  expect(camera.style.left).toBe("0%");
  expect(camera.style.top).toBe("100%");

  fireEvent.pointerMove(camera, { ...pointer, clientX: 146, clientY: 250 });
  expect(parseFloat(camera.style.left)).toBeCloseTo(106 / 240 * 100);
  expect(parseFloat(camera.style.top)).toBeCloseTo(200 / 208 * 100);
  fireEvent.pointerUp(camera, { ...pointer, clientX: 146, clientY: 250 });
  fireEvent.click(camera, { detail: 1 });
  expect(camera.style.left).toBe("50%");
  expect(camera.style.top).toBe("100%");
  expect(camera.style.transform).toBe("translate(-50%, -100%)");

  fireEvent.pointerDown(camera, pointer);
  fireEvent.pointerUp(camera, pointer);
  fireEvent.click(camera, { detail: 1 });
  expect(camera.style.left).toBe("0%");
  expect(camera.style.top).toBe("100%");
});

it("moves to adjacent positions with arrow keys and restores the snap when a drag is canceled", () => {
  const camera = renderCamera(<video />);
  camera.focus();
  fireEvent.keyDown(camera, { key: "ArrowLeft" });
  fireEvent.keyDown(camera, { key: "ArrowDown" });
  expect(camera.style.left).toBe("50%");
  expect(camera.style.top).toBe("50%");

  fireEvent.pointerDown(camera, pointer);
  fireEvent.pointerMove(camera, { ...pointer, clientX: 80, clientY: 80 });
  expect(camera.hasAttribute("data-dragging")).toBe(true);
  fireEvent.keyDown(camera, { key: "Escape" });
  expect(camera.releasePointerCapture).toHaveBeenCalledWith(pointer.pointerId);
  expect(camera.hasAttribute("data-dragging")).toBe(false);
  expect(camera.style.left).toBe("50%");
  expect(camera.style.top).toBe("50%");

  fireEvent.pointerDown(camera, pointer);
  fireEvent.pointerMove(camera, { ...pointer, clientX: 80, clientY: 80 });
  fireEvent.pointerCancel(camera, pointer);
  expect(camera.hasAttribute("data-dragging")).toBe(false);
  expect(camera.style.left).toBe("50%");
  expect(camera.style.top).toBe("50%");
});

it("lets the minimized camera expand on tap, suppresses the drag click, and leaves camera controls clickable", () => {
  const expand = vi.fn();
  const cancel = vi.fn();
  const switchCamera = vi.fn();
  const camera = renderCamera(<>
    <button data-live-drag="" onClick={expand}>Expand video</button>
    <button onClick={cancel}>Cancel photo</button>
    <button onClick={switchCamera}>Switch camera</button>
  </>);
  const expandButton = screen.getByRole("button", { name: "Expand video" });
  Object.assign(expandButton, { setPointerCapture: vi.fn() });
  const touch = { ...pointer, pointerType: "touch" };

  fireEvent.pointerDown(expandButton, touch);
  fireEvent.pointerUp(expandButton, touch);
  expect(fireEvent.touchEnd(expandButton)).toBe(false);
  expect(expand).toHaveBeenCalledOnce();

  fireEvent.pointerDown(expandButton, touch);
  fireEvent.pointerMove(expandButton, { ...touch, clientX: 50 });
  fireEvent.pointerUp(expandButton, { ...touch, clientX: 50 });
  fireEvent.touchEnd(expandButton);
  fireEvent.click(expandButton, { detail: 1 });
  expect(expand).toHaveBeenCalledOnce();
  expect(camera.style.left).toBe("0%");
  expect(expandButton.setPointerCapture).toHaveBeenCalledTimes(2);

  for (const [label, action] of [["Cancel photo", cancel], ["Switch camera", switchCamera]] as const) {
    const button = screen.getByRole("button", { name: label });
    fireEvent.pointerDown(button, touch);
    fireEvent.pointerMove(button, { ...touch, clientX: 390, clientY: 300 });
    fireEvent.pointerUp(button, { ...touch, clientX: 390, clientY: 300 });
    fireEvent.click(button, { detail: 1 });
    expect(action).toHaveBeenCalledOnce();
  }
  expect(camera.setPointerCapture).not.toHaveBeenCalled();
  expect(camera.style.left).toBe("0%");
  expect(camera.style.top).toBe("0%");

  // A canceled pointer has no trailing click. The next tap can still expand.
  fireEvent.pointerDown(expandButton, touch);
  fireEvent.pointerMove(expandButton, { ...touch, clientY: 190 });
  fireEvent.pointerCancel(expandButton, touch);
  fireEvent.pointerDown(expandButton, touch);
  fireEvent.pointerUp(expandButton, touch);
  fireEvent.click(expandButton, { detail: 1 });
  expect(expand).toHaveBeenCalledTimes(2);
});
