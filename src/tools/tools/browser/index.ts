import { ToolManager } from "../../ToolManager";
import { clearTool } from "./clearTool";
import { clickTool } from "./clickTool";
import { fillTextTool } from "./fillTextTool";
import { findElementsTool } from "./findElementsTool";
import { getAriaSnapshotTool } from "./getAriaSnapshotTool";
import { getNavigationPolicyTool } from "./getNavigationPolicyTool";
import { getTextContentTool } from "./getTextContentTool";
import { inspectElementTool } from "./inspectElementTool";
import { listTabsTool } from "./listTabsTool";
import { navigateTool } from "./navigateTool";
import { newTabTool } from "./newTabTool";
import { reloadTool } from "./reloadTool";
import { screenshotTool } from "./screenshotTool";
import { scrollIntoViewTool } from "./scrollIntoViewTool";
import { scrollTool } from "./scrollTool";
import { selectOptionTool } from "./selectOptionTool";
import { setCheckedTool } from "./setCheckedTool";

export function createBrowserToolManager(): ToolManager {
  return new ToolManager()
    .addTool(clearTool)
    .addTool(clickTool)
    .addTool(fillTextTool)
    .addTool(findElementsTool)
    .addTool(getAriaSnapshotTool)
    .addTool(getNavigationPolicyTool)
    .addTool(getTextContentTool)
    .addTool(inspectElementTool)
    .addTool(listTabsTool)
    .addTool(navigateTool)
    .addTool(newTabTool)
    .addTool(reloadTool)
    .addTool(screenshotTool)
    .addTool(scrollIntoViewTool)
    .addTool(scrollTool)
    .addTool(selectOptionTool)
    .addTool(setCheckedTool);
}
