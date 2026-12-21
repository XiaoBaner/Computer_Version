import assert from "node:assert/strict";
import { test } from "node:test";
import { stampFor, weatherText, iconFor, DEFAULT_CITY } from "../../web/avatar-preview/v4/clock-weather.mjs";

test("v4 clock follows the selected city's timezone instead of a fixed demo stamp", () => {
  const instant = new Date("2026-12-21T12:05:00Z");
  assert.equal(stampFor("Asia/Shanghai", instant), "20:05");
  assert.equal(stampFor("Europe/London", instant), "12:05");
  assert.notEqual(stampFor("Asia/Shanghai", instant), "15:40");
});

test("v4 weather line uses the real place, condition and temperature", () => {
  assert.equal(weatherText({ place: "北京", label: "晴", temp: "3°" }), "北京 · 晴 · 3°");
  assert.equal(weatherText({ place: "上海", label: "暂无天气" }), "上海 · 暂无天气");
  assert.equal(DEFAULT_CITY, "昆明");
});

test("weather icon matches condition and day/night", () => {
  assert.equal(iconFor("clear", "day"), "☀");
  assert.equal(iconFor("clear", "night"), "☾");
  assert.equal(iconFor("rain", "day"), "☂");
  assert.equal(iconFor("snow", "night"), "❄");
  assert.equal(iconFor("unknown", "day"), "◷");
});
