import {test} from "@playwright/test";
import {professionalTimeline} from "./professional-timeline.ts";

test("真实视听工程可试算新剪法并在管理方案和历史中对照、播放和撤销", professionalTimeline("stdio"));
