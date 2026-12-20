import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  assetBrowserProps: null as { previewPresentation?: string } | null,
}));

vi.mock("../../../features/userAssets", () => ({
  AssetBrowser: (props: { previewPresentation?: string }) => {
    mocks.assetBrowserProps = props;
    return <div data-testid="asset-browser" />;
  },
}));

import { AssetsSidebarView } from "../AssetsSidebarView";

describe("AssetsSidebarView", () => {
  beforeEach(() => {
    mocks.assetBrowserProps = null;
  });

  it("keeps the production asset preview on the modal presentation", () => {
    render(<AssetsSidebarView />);

    expect(screen.getByTestId("asset-browser")).toBeInTheDocument();
    expect(mocks.assetBrowserProps?.previewPresentation).toBeUndefined();
  });

  it("keeps the browser available without a legacy editor overlay", () => {
    render(<AssetsSidebarView />);

    expect(screen.getByTestId("asset-browser")).toBeInTheDocument();
    expect(mocks.assetBrowserProps).not.toBeNull();
  });
});
