import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { startBrowserSignIn } from "@/lib/sync/firebase";
import { useAuthState } from "@/stores/syncStore";
import { SignInView } from "./SignInView";

vi.mock("@/stores/syncStore", () => ({
  useAuthState: vi.fn(),
  useSyncStore: () => null,
}));
vi.mock("@/lib/sync/firebase", () => ({
  startBrowserSignIn: vi.fn(() => new Promise(() => {})),
}));

it("keeps the sign-in background draggable while leaving controls clickable", () => {
  vi.mocked(useAuthState).mockReturnValue("loading");
  const { container, rerender } = render(<SignInView />);
  const checkBackdrop = () => expect(container.firstElementChild).toHaveAttribute("data-tauri-drag-region");
  checkBackdrop();

  vi.mocked(useAuthState).mockReturnValue("signedOut");
  rerender(<SignInView />);
  checkBackdrop();
  for (const button of screen.getAllByRole("button")) {
    expect(button).not.toHaveAttribute("data-tauri-drag-region");
    expect(button.querySelector("[data-tauri-drag-region]")).toBeNull();
  }

  fireEvent.click(screen.getByRole("button", { name: "Continue with Google" }));
  expect(startBrowserSignIn).toHaveBeenCalledOnce();
  expect(screen.getByText(/Waiting for your browser/)).toBeInTheDocument();
  checkBackdrop();
});
