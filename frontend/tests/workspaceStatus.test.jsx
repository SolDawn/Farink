import { afterEach, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { FontControls } from "../src/components/WorkspaceStatus";
import { FileSourceEditor, scrollEditorToLine } from "../src/components/FileSourceEditor";

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

test("font buttons enforce limits, step by one and reset", () => {
  const change = vi.fn();
  const view = render(<FontControls size={10} change={change} />);
  expect(screen.getByLabelText("减小字号").disabled).toBe(true);
  fireEvent.click(screen.getByLabelText("增大字号"));
  expect(change).toHaveBeenLastCalledWith(11);
  view.rerender(<FontControls size={22} change={change} />);
  expect(screen.getByLabelText("增大字号").disabled).toBe(true);
  fireEvent.click(screen.getByText("22px"));
  expect(change).toHaveBeenLastCalledWith(13);
});

test("editor keeps text and scales line offsets with the selected font size", () => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const props = { text: "example\n".repeat(80), format: "text", onChange: vi.fn() };
  const view = render(<FileSourceEditor {...props} fontSize={13} />);
  const field = screen.getByRole("textbox");
  const root = field.closest(".file-source");
  expect(root.style.lineHeight).toBe("22px");
  view.rerender(<FileSourceEditor {...props} fontSize={20} />);
  expect(root.style.lineHeight).toBe("34px");
  field.style.lineHeight = root.style.lineHeight;
  scrollEditorToLine(field, 12);
  expect(field.scrollTop).toBe(352);
  expect(field.value).toBe(props.text);
  expect(props.onChange).not.toHaveBeenCalled();
});