import test from "node:test";
import assert from "node:assert/strict";
import { defaultDeliverySchedule, findDeliveryWindow, scheduledDeliveryDate, splitDeliveryWindows, validDeliverySchedule } from "../src/utils/deliverySchedule.js";

test("the launch schedule offers two four-hour windows", () => {
 assert.deepEqual(splitDeliveryWindows(), [
  {startMinute:840,endMinute:1080},
  {startMinute:1080,endMinute:1320}
 ]);
});

test("changed opening times split into consecutive windows", () => {
 const schedule={startMinute:840,endMinute:1020,periods:4};
 const windows=splitDeliveryWindows(schedule);
 assert.deepEqual(windows.map(window=>window.startMinute),[840,885,930,975]);
 assert.equal(windows.at(-1).endMinute,1020);
 assert.deepEqual(splitDeliveryWindows({...defaultDeliverySchedule(),periods:3}).map(window=>window.startMinute),[840,1000,1160]);
 assert.equal(findDeliveryWindow(schedule,{startMinute:840,endMinute:1080}),undefined);
 assert.deepEqual(findDeliveryWindow(schedule,windows[0]),windows[0]);
});

test("invalid dates and period counts cannot be saved", () => {
 const schedule=defaultDeliverySchedule();
 for(const change of [{endMinute:840},{startMinute:-1},{endMinute:1440},{periods:0},{periods:2.5},{periods:25},{endMinute:841}])
  assert.equal(validDeliverySchedule({...schedule,...change}),false);
});

test("tomorrow rolls over at Cairo midnight", () => {
 assert.equal(scheduledDeliveryDate(new Date("2026-12-04T21:59:00Z"),24),"2026-12-05");
 assert.equal(scheduledDeliveryDate(new Date("2026-12-04T22:00:00Z"),24),"2026-12-06");
});
