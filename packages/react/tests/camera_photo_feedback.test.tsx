// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { CaltraLiveSnapshot } from "@caltra/client";
import { afterEach, expect, it, vi } from "vitest";
import { CameraPhotoFeedback } from "../src/ui/camera_photo_feedback.js";

type Capture = NonNullable<CaltraLiveSnapshot["photoCapture"]>;
const counting: Capture = { id: "first", remaining: 3, status: "countdown" };
const saving: Capture = { id: "first", remaining: 0, status: "saving", previewUrl: "blob:camera-still" };
const claimAnimation = () => true;

afterEach(cleanup);

it("announces the current count and keeps Cancel focused and actionable as the number updates", () => {
  const cancel = vi.fn();
  const layout = { layout: "fullscreen", onCancel: cancel, claimAnimation } as const;
  const { container, rerender } = render(<CameraPhotoFeedback capture={null} {...layout} />);
  const announcement = screen.getByRole("status");
  rerender(<CameraPhotoFeedback capture={counting} {...layout} />);
  const button = screen.getByRole("button", { name: "Cancel photo" });
  button.focus();
  expect(announcement.textContent).toBe("Taking photo in 3");
  expect(container.querySelector("img")).toBeNull();

  rerender(<CameraPhotoFeedback capture={{ ...counting, remaining: 2 }} {...layout} />);
  expect(announcement.textContent).toBe("Taking photo in 2");
  expect(document.activeElement).toBe(button);
  fireEvent.click(button);
  expect(cancel).toHaveBeenCalledOnce();

  rerender(<CameraPhotoFeedback capture={null} {...layout} />);
  expect(announcement.textContent).toBe("");
  expect(screen.queryByRole("button", { name: "Cancel photo" })).toBeNull();
  expect(container.querySelector("img")).toBeNull();
});

it("shows the instant still after it loads, preserves it through save, and clears expired feedback", () => {
  const cancel = vi.fn();
  const layout = { layout: "compact", onCancel: cancel, claimAnimation } as const;
  const { container, rerender } = render(<CameraPhotoFeedback capture={saving} {...layout} />);
  const announcement = screen.getByRole("status");
  const still = container.querySelector("img")!;
  expect(announcement.textContent).toBe("Saving photo…");
  expect(screen.queryByRole("button", { name: "Cancel photo" })).toBeNull();
  expect(still.getAttribute("src")).toBe(saving.previewUrl);
  expect(still.parentElement?.hasAttribute("data-loaded")).toBe(false);
  fireEvent.load(still);
  expect(still.parentElement?.hasAttribute("data-loaded")).toBe(true);
  expect(still.parentElement?.hasAttribute("data-animate")).toBe(true);

  rerender(<CameraPhotoFeedback capture={{ ...saving, status: "saved" }} {...layout} />);
  expect(announcement.textContent).toBe("Photo saved");
  expect(container.querySelector("img")).toBe(still);

  rerender(<CameraPhotoFeedback capture={null} {...layout} />);
  expect(announcement.textContent).toBe("");
  expect(still.isConnected).toBe(false);
});

it("announces a failed capture and allows the next request to begin with an unloaded still", () => {
  const cancel = vi.fn();
  const layout = { layout: "minimized", onCancel: cancel, claimAnimation } as const;
  const { container, rerender } = render(<CameraPhotoFeedback capture={saving} {...layout} />);
  const previous = container.querySelector("img")!;
  fireEvent.load(previous);

  rerender(<CameraPhotoFeedback capture={{ ...saving, status: "failed" }} {...layout} />);
  expect(screen.getByRole("status").textContent).toBe("Could not save photo");

  rerender(<CameraPhotoFeedback capture={{ ...saving, id: "second", previewUrl: "blob:second-still" }} {...layout} />);
  const current = container.querySelector("img")!;
  expect(current).not.toBe(previous);
  expect(current.parentElement?.hasAttribute("data-loaded")).toBe(false);
  expect(screen.getByRole("status").textContent).toBe("Saving photo…");
});

it("keeps the captured still visible when its save cannot be confirmed", () => {
  const { container, rerender } = render(<CameraPhotoFeedback capture={saving} layout="compact"
    onCancel={vi.fn()} claimAnimation={claimAnimation} />);
  const still = container.querySelector("img")!;
  fireEvent.load(still);

  rerender(<CameraPhotoFeedback capture={{ ...saving, status: "unconfirmed" }} layout="compact"
    onCancel={vi.fn()} claimAnimation={claimAnimation} />);
  expect(screen.getByRole("status").textContent).toBe("Photo save unconfirmed");
  expect(container.querySelector("img")).toBe(still);
});
