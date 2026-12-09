import {test} from "@playwright/test";
import {professionalTimeline} from "../../task-view/tests/professional-timeline.ts";

test("独立桌面审阅真实视听工程、播放前后版本并撤销整组改动", professionalTimeline("desktop"));
