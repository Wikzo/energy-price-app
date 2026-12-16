const TIME_ZONE = "Europe/Copenhagen";
const API_BASE = "https://stromligning.dk/api/prices";

const PRICE_QUERY = "productId=altid-energi&supplierId=trefor_el-net_c&customerGroupId=c";

// Hours priced above this (kr/kWh, total incl. tariffs/taxes) get a warning icon.
// Over the past year ~0.8% of hours exceeded 4 kr; the 2025-26 average was ~1.5 kr.
const HIGH_PRICE_THRESHOLD = 4.0;

// The API allows 15 requests per 15 minutes per IP, so fetched prices are reused.
const CACHE_MAX_AGE_MS = 60 * 60000;
// Shorter while today or tomorrow is missing, e.g. before tomorrow is published.
const INCOMPLETE_MAX_AGE_MS = 10 * 60000;
const RETRY_AFTER_FAILURE_MS = 2 * 60000;

// Fixed limits (kr/kWh) for colouring a whole day's average.
const DAY_AVG_CHEAP_BELOW = 1.2;
const DAY_AVG_EXPENSIVE_ABOVE = 1.8;
const LEVEL_NAMES = { cheap: "Cheap", mid: "Medium", expensive: "Expensive" };

const dateKeyFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: TIME_ZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
});

const hourFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  hourCycle: "h23",
  hour: "2-digit",
});

const headerDateFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIME_ZONE,
  weekday: "long",
  day: "numeric",
  month: "long",
});

function localDateKey(date) {
  return dateKeyFormatter.format(date);
}

function localHour(date) {
  return parseInt(hourFormatter.format(date), 10);
}

function pad(n) {
  return String(n).padStart(2, "0");
}

function formatHourRange(startHour, endHour) {
  return `${pad(startHour)}:00–${pad(endHour === 0 ? 24 : endHour)}:00`;
}

function formatPrice(value) {
  return `${value.toFixed(2)} kr`;
}

function formatTimeUntil(deltaHours, now) {
  const nowFractionMs = now.getUTCMinutes() * 60000 + now.getUTCSeconds() * 1000 + now.getUTCMilliseconds();
  const msUntil = deltaHours * 3600000 - nowFractionMs;
  if (msUntil <= 0) return "now";
  const totalMinutes = Math.round(msUntil / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `in ${minutes}m`;
  if (minutes === 0) return `in ${hours}h`;
  return `in ${hours}h ${minutes}m`;
}

function classifyDayAverage(avg) {
  if (avg < DAY_AVG_CHEAP_BELOW) return "cheap";
  if (avg > DAY_AVG_EXPENSIVE_ABOVE) return "expensive";
  return "mid";
}

// Ranks any price against a day's hours, the same way the bars are coloured.
function classifyAgainst(value, dayPrices) {
  if (value > HIGH_PRICE_THRESHOLD) return "expensive";
  const rank = dayPrices.filter((v) => v < value).length;
  if (rank < dayPrices.length / 3) return "cheap";
  if (rank < (2 * dayPrices.length) / 3) return "mid";
  return "expensive";
}

function classifyTertiles(values) {
  return values.map((v) => classifyAgainst(v, values));
}

// Position in a day where the given clock hour begins. Differs from the hour
// itself on the 23- and 25-hour days when the clocks change.
function hourPosition(day, hour) {
  return day.filter((slot) => slot.hour < hour).length;
}

// Hour ranges to search, as [start, end) indexes into a timeline of today's
// hours followed by tomorrow's. "to" <= "from" means the interval crosses
// midnight; for today that includes the tail of last night's interval.
function intervalRanges(from, to, today, tomorrow, isToday) {
  const day = isToday ? today : tomorrow;
  const offset = isToday ? 0 : today.length;
  if (to > from) return [[offset + hourPosition(day, from), offset + hourPosition(day, to)]];
  // The day after tomorrow has no prices, so its hours only need to be past the end.
  const nextEnd = isToday ? hourPosition(tomorrow, to) : to;
  const tonight = [offset + hourPosition(day, from), offset + day.length + nextEnd];
  return isToday ? [[0, hourPosition(today, to)], tonight] : [tonight];
}

// Cheapest run of windowSize hours lying entirely within one of the ranges.
function findCheapestWindow(prices, windowSize, ranges, minStart = 0) {
  let best = null;
  for (const [rangeStart, rangeEnd] of ranges) {
    const lastEnd = Math.min(rangeEnd, prices.length);
    for (let start = Math.max(rangeStart, minStart); start + windowSize <= lastEnd; start++) {
      const slice = prices.slice(start, start + windowSize);
      const avg = slice.reduce((sum, v) => sum + v, 0) / windowSize;
      if (!best || avg < best.avg) {
        best = { start, end: start + windowSize, avg };
      }
    }
  }
  return best;
}

function computeStats(hours) {
  let minHour = 0;
  let maxHour = 0;
  let sum = 0;
  hours.forEach((v, i) => {
    if (v < hours[minHour]) minHour = i;
    if (v > hours[maxHour]) maxHour = i;
    sum += v;
  });
  return {
    min: { hour: minHour, price: hours[minHour] },
    max: { hour: maxHour, price: hours[maxHour] },
    avg: sum / hours.length,
  };
}

async function fetchPrices() {
  const now = new Date();
  const fromDate = new Date(now.getTime() - 24 * 3600 * 1000);
  fromDate.setUTCMinutes(0, 0, 0);
  const from = fromDate.toISOString();
  const to = new Date(now.getTime() + 48 * 3600 * 1000).toISOString();
  const url = `${API_BASE}?${PRICE_QUERY}&from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&aggregation=1h&aggregationMethod=mean`;

  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`API request failed with status ${res.status}`);
  }
  const data = await res.json();
  return data.prices || [];
}

// The date after a "YYYY-MM-DD" key.
function nextDateKey(dateKey) {
  const [year, month, day] = dateKey.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day + 1)).toISOString().slice(0, 10);
}

// One slot per real hour of the local day, with a null price where none is known.
function buildDay(entries, dateKey) {
  const prices = new Map(entries.map((e) => [new Date(e.date).getTime(), e.price.total]));
  const utcMidnight = Date.parse(`${dateKey}T00:00:00Z`);
  const day = [];
  // Local midnight is a few hours off UTC midnight, so scan wider than the day.
  for (let h = -3; h < 27; h++) {
    const time = utcMidnight + h * 3600000;
    const date = new Date(time);
    if (localDateKey(date) !== dateKey) continue;
    day.push({ time, hour: localHour(date), price: prices.get(time) ?? null });
  }
  return day;
}

function isComplete(day) {
  return day.every((slot) => slot.price !== null);
}

let priceCache = null; // { entries, fetchedAt }
let lastFailure = null; // { error, failedAt }
let pendingFetch = null;

function isCacheStale(now) {
  if (!priceCache) return true;
  const { entries, fetchedAt } = priceCache;
  if (localDateKey(now) !== localDateKey(new Date(fetchedAt))) return true;
  const todayKey = localDateKey(now);
  const complete = [todayKey, nextDateKey(todayKey)].every((key) => isComplete(buildDay(entries, key)));
  return now - fetchedAt >= (complete ? CACHE_MAX_AGE_MS : INCOMPLETE_MAX_AGE_MS);
}

// Returns the newest prices available, plus the error if they couldn't be updated.
async function getPrices() {
  const now = new Date();
  const backingOff = lastFailure && now - lastFailure.failedAt < RETRY_AFTER_FAILURE_MS;
  if (isCacheStale(now) && !backingOff) {
    // Quick successive tab clicks share one request.
    pendingFetch ??= fetchPrices()
      .then((entries) => {
        priceCache = { entries, fetchedAt: Date.now() };
        lastFailure = null;
      })
      .catch((error) => {
        lastFailure = { error, failedAt: Date.now() };
      })
      .finally(() => {
        pendingFetch = null;
      });
  }
  await pendingFetch;
  return { entries: priceCache?.entries, error: lastFailure?.error };
}

function renderStats(prefix, day) {
  const stats = computeStats(day.map((slot) => slot.price));
  document.getElementById(`${prefix}-min-value`).textContent = formatPrice(stats.min.price);
  document.getElementById(`${prefix}-min-hour`).textContent = `kl. ${pad(day[stats.min.hour].hour)}`;
  document.getElementById(`${prefix}-max-value`).textContent = formatPrice(stats.max.price);
  document.getElementById(`${prefix}-max-hour`).textContent = `kl. ${pad(day[stats.max.hour].hour)}`;
  const avgEl = document.getElementById(`${prefix}-avg-value`);
  avgEl.textContent = formatPrice(stats.avg);
  const level = classifyDayAverage(stats.avg);
  avgEl.parentElement.className = `stat level-${level}`;
  document.getElementById(`${prefix}-avg-level`).textContent = LEVEL_NAMES[level];
}

// How much cheaper or dearer tomorrow's price is than today's.
function comparePrices(todayPrice, tomorrowPrice) {
  // A percentage of a price around zero says nothing.
  if (Math.abs(todayPrice) < 0.01) return null;
  const percent = Math.round(((tomorrowPrice - todayPrice) / Math.abs(todayPrice)) * 100);
  if (percent === 0) return { direction: "same", short: "±0%", long: "Same as today" };
  const direction = percent < 0 ? "down" : "up";
  const short = `${percent < 0 ? "▼" : "▲"} ${Math.abs(percent)}%`;
  const long = `${short} ${direction === "down" ? "cheaper" : "more expensive"} than today`;
  return { direction, short, long, percent: Math.abs(percent) };
}

// subject names what was compared, for the tooltip.
function renderDiff(element, baseClass, diff, text, subject) {
  element.hidden = !diff;
  if (!diff) return;
  element.className = `${baseClass} diff-${diff.direction}`;
  element.textContent = diff[text];
  const words = { down: "cheaper than", up: "more expensive than", same: "about the same as" };
  element.title = `Tomorrow's ${subject} is ${words[diff.direction]} today's`;
}

// rows: [{ index, hour, price, color }], with index on the timeline that starts today.
function renderPriceList(listId, rows, currentIndex, cheapestWindow, ranges, tomorrowStart) {
  const list = document.getElementById(listId);
  list.innerHTML = "";
  const maxPrice = Math.max(...rows.map((r) => r.price));

  rows.forEach(({ index, hour, price, color }, position) => {
    const row = document.createElement("div");
    row.className = "price-row";
    if (index === currentIndex) row.classList.add("current-hour");
    if (cheapestWindow && index >= cheapestWindow.start && index < cheapestWindow.end) {
      row.classList.add("cheapest-window");
    }
    if (ranges && !ranges.some(([start, end]) => index >= start && index < end)) {
      row.classList.add("outside-interval");
    }
    if (index === tomorrowStart && position > 0) row.classList.add("next-day-start");

    const hourEl = document.createElement("span");
    hourEl.className = "row-hour";
    hourEl.textContent = formatHourRange(hour, (hour + 1) % 24);

    const priceEl = document.createElement("span");
    priceEl.className = "row-price";
    priceEl.textContent = formatPrice(price);

    const warningEl = document.createElement("span");
    if (price > HIGH_PRICE_THRESHOLD) {
      warningEl.className = "row-warning";
      warningEl.textContent = "!";
      warningEl.title = "Very high price – avoid this hour if possible";
      warningEl.setAttribute("role", "img");
      warningEl.setAttribute("aria-label", "Very high price");
    }

    const track = document.createElement("div");
    track.className = "bar-track";
    const fill = document.createElement("div");
    fill.className = `bar-fill ${color}`;
    fill.style.width = `${(price / maxPrice) * 100}%`;
    track.appendChild(fill);

    row.append(hourEl, priceEl, warningEl, track);
    list.appendChild(row);
  });
}

function toRows(day, offset) {
  const colors = classifyTertiles(day.map((slot) => slot.price));
  return day.map(({ hour, price }, i) => ({ index: offset + i, hour, price, color: colors[i] }));
}

async function main() {
  const statusEl = document.getElementById("status-message");
  const currentDateEl = document.getElementById("current-date");

  const todaySection = document.getElementById("today-section");
  const tomorrowSection = document.getElementById("tomorrow-section");
  const tabToday = document.getElementById("tab-today");
  const tabTomorrow = document.getElementById("tab-tomorrow");
  const todayCheapBadge = document.getElementById("today-cheap-badge");
  const tomorrowCheapBadge = document.getElementById("tomorrow-cheap-badge");
  const resultEl = document.getElementById("cheapest-result");
  const tomorrowNote = document.getElementById("tomorrow-note");
  const compareEl = document.getElementById("window-compare");
  const tomorrowTabDiff = document.getElementById("tomorrow-tab-diff");
  const tomorrowAvgDiff = document.getElementById("tomorrow-avg-diff");

  const MIN_WINDOW = 1;
  const MAX_WINDOW = 24;
  let windowSize = 1;
  let activeTab = "today";
  // Hours of the day to search within; reset on reload.
  let intervalFrom = 0;
  let intervalTo = 24;

  const windowValueEl = document.getElementById("window-value");
  const decrementBtn = document.getElementById("window-decrement");
  const incrementBtn = document.getElementById("window-increment");

  const fromSelect = document.getElementById("interval-from");
  const toSelect = document.getElementById("interval-to");
  const resetBtn = document.getElementById("interval-reset");
  for (let h = 0; h < 24; h++) {
    fromSelect.add(new Option(`${pad(h)}:00`, h));
    toSelect.add(new Option(`${pad(h + 1)}:00`, h + 1));
  }
  fromSelect.value = intervalFrom;
  toSelect.value = intervalTo;

  let now, today, tomorrow, currentIndex, todayComplete, tomorrowComplete;

  function updateStepperButtons() {
    decrementBtn.disabled = windowSize <= MIN_WINDOW;
    incrementBtn.disabled = windowSize >= MAX_WINDOW;
  }

  function updateTabs() {
    todaySection.hidden = activeTab !== "today";
    tomorrowSection.hidden = activeTab !== "tomorrow";
    tabToday.classList.toggle("active", activeTab === "today");
    tabTomorrow.classList.toggle("active", activeTab === "tomorrow");
    tabToday.setAttribute("aria-selected", String(activeTab === "today"));
    tabTomorrow.setAttribute("aria-selected", String(activeTab === "tomorrow"));
  }

  function isFullDay() {
    return intervalFrom === 0 && intervalTo === 24;
  }

  // Says in words what the tab's percentage means, on the Today tab only.
  function updateComparison(todayWindow, tomorrowWindow) {
    const diff = todayWindow && tomorrowWindow ? comparePrices(todayWindow.avg, tomorrowWindow.avg) : null;
    compareEl.hidden = activeTab !== "today" || !diff || diff.direction === "same";
    if (compareEl.hidden) return;
    const change = document.createElement("strong");
    change.className = `diff-${diff.direction}`;
    change.textContent = `${diff.percent}% ${diff.direction === "down" ? "cheaper" : "more expensive"}`;
    compareEl.replaceChildren("Tomorrow: ", change);
  }

  // The tab compares the two cheapest windows, so it follows the interval and hours.
  function updateTabDiff(todayWindow, tomorrowWindow) {
    const diff = todayWindow && tomorrowWindow ? comparePrices(todayWindow.avg, tomorrowWindow.avg) : null;
    renderDiff(tomorrowTabDiff, "tab-diff", diff, "short", `cheapest ${windowSize}h`);
  }

  // A dot on the day whose cheapest window is lower. A day where no window fits loses.
  function updateCheapBadges(todayWindow, tomorrowWindow) {
    const comparable = todayComplete && tomorrowComplete;
    const todayAvg = todayWindow?.avg ?? Infinity;
    const tomorrowAvg = tomorrowWindow?.avg ?? Infinity;
    // The tolerance keeps rounding noise from separating equal averages.
    todayCheapBadge.hidden = !(comparable && todayAvg < tomorrowAvg - 1e-9);
    tomorrowCheapBadge.hidden = !(comparable && tomorrowAvg < todayAvg - 1e-9);
  }

  function updateResult(windowResult, complete) {
    if (!complete) {
      resultEl.textContent = "";
      return;
    }

    // An overnight interval runs past the published prices until the next day's arrive.
    const overnight = intervalTo <= intervalFrom;
    const truncated = overnight && (activeTab === "tomorrow" || !tomorrowComplete);
    const truncatedNote = truncated ? " Prices after midnight aren't published yet." : "";

    if (!windowResult) {
      if (isFullDay()) {
        resultEl.textContent = `Not enough hours left today for a ${windowSize}h window.`;
      } else {
        const interval = formatHourRange(intervalFrom, intervalTo);
        resultEl.textContent = `No ${windowSize}h window fits in ${interval} ${activeTab}.${truncatedNote}`;
      }
      return;
    }

    const { start, end, avg } = windowResult;
    const timeline = today.concat(tomorrow);
    const startsTomorrow = activeTab === "today" && start >= today.length;
    const crossesMidnight = start < today.length && end > today.length;
    const range = formatHourRange(timeline[start].hour, (timeline[end - 1].hour + 1) % 24);

    resultEl.textContent = "Cheapest ";
    const windowSizeEl = document.createElement("strong");
    windowSizeEl.textContent = `${windowSize}h`;
    resultEl.appendChild(windowSizeEl);
    resultEl.append(
      ` in a row: ${startsTomorrow ? "tomorrow " : ""}${range}${crossesMidnight ? " (into tomorrow)" : ""} (`
    );
    const avgEl = document.createElement("strong");
    // Ranked against the hours of the day the window starts on.
    const startDay = start >= today.length ? tomorrow : today;
    avgEl.className = `level-${classifyAgainst(avg, startDay.map((slot) => slot.price))}`;
    avgEl.textContent = `avg ${avg.toFixed(2)} kr/kWh`;
    resultEl.append(avgEl, ") ");
    const timeUntilEl = document.createElement("strong");
    timeUntilEl.className = "time-until";
    timeUntilEl.textContent = formatTimeUntil(start - currentIndex, now);
    resultEl.appendChild(timeUntilEl);
    resultEl.append(truncatedNote);
  }

  function render() {
    now = new Date();
    windowValueEl.textContent = windowSize;
    updateStepperButtons();
    updateTabs();
    resetBtn.hidden = isFullDay();

    const overnight = intervalTo <= intervalFrom;
    const tomorrowRows = tomorrowComplete ? toRows(tomorrow, today.length) : [];
    // Timeline: today followed by tomorrow. Unpublished hours are never searched.
    const prices = today.concat(tomorrowComplete ? tomorrow : []).map((slot) => slot.price);

    let todayWindow = null;
    let tomorrowWindow = null;

    if (todayComplete) {
      const ranges = intervalRanges(intervalFrom, intervalTo, today, tomorrow, true);
      todayWindow = findCheapestWindow(prices, windowSize, ranges, currentIndex);
      let rows = toRows(today, 0);
      if (overnight) {
        // Keep one day of rows, swapping past hours for tomorrow's so the window stays visible.
        const all = rows.concat(tomorrowRows);
        const wanted = Math.max(
          Math.min(currentIndex, hourPosition(today, intervalTo)),
          todayWindow ? todayWindow.end - today.length : 0
        );
        const first = Math.min(wanted, all.length - today.length);
        rows = all.slice(first, first + today.length);
      }
      renderStats("today", today);
      renderPriceList("today-list", rows, currentIndex, todayWindow, isFullDay() ? null : ranges, today.length);
      if (activeTab === "today") updateResult(todayWindow, true);
    }

    if (tomorrowComplete) {
      const ranges = intervalRanges(intervalFrom, intervalTo, today, tomorrow, false);
      tomorrowWindow = findCheapestWindow(prices, windowSize, ranges);
      renderStats("tomorrow", tomorrow);
      // This line sits under the day's average, so it compares whole days.
      const dayAvg = (day) => computeStats(day.map((slot) => slot.price)).avg;
      const dayDiff = todayComplete ? comparePrices(dayAvg(today), dayAvg(tomorrow)) : null;
      renderDiff(tomorrowAvgDiff, "stat-diff", dayDiff, "long", "average");
      renderPriceList("tomorrow-list", tomorrowRows, null, tomorrowWindow, isFullDay() ? null : ranges, today.length);
      if (activeTab === "tomorrow") updateResult(tomorrowWindow, true);
    }

    if (activeTab === "today" && !todayComplete) updateResult(null, false);
    updateComparison(todayWindow, tomorrowWindow);
    updateTabDiff(todayWindow, tomorrowWindow);
    updateCheapBadges(todayWindow, tomorrowWindow);
  }

  async function loadData() {
    const { entries, error } = await getPrices();

    statusEl.hidden = !error;
    statusEl.classList.toggle("error", Boolean(error));
    if (error) {
      statusEl.textContent = entries
        ? `Couldn't update prices: ${error.message}. Showing the last fetched ones.`
        : `Couldn't load prices: ${error.message}`;
    }
    if (!entries) throw error;

    now = new Date();
    currentDateEl.textContent = headerDateFormatter.format(now);
    const todayKey = localDateKey(now);

    today = buildDay(entries, todayKey);
    tomorrow = buildDay(entries, nextDateKey(todayKey));
    currentIndex = today.filter((slot) => slot.time + 3600000 <= now.getTime()).length;

    todayComplete = isComplete(today);
    tomorrowComplete = isComplete(tomorrow);

    if (!todayComplete) {
      statusEl.hidden = false;
      statusEl.classList.add("error");
      statusEl.textContent = "Today's prices are incomplete or unavailable.";
    }

    if (activeTab === "tomorrow" && !tomorrowComplete) {
      activeTab = "today";
    }
    tabTomorrow.disabled = !tomorrowComplete;
    tomorrowNote.hidden = tomorrowComplete;
    // Day-ahead prices are normally published in the early afternoon.
    tomorrowNote.textContent = localHour(now) < 13 ? "from ~13:00" : "not out yet";
  }

  async function refresh() {
    try {
      await loadData();
    } catch {
      return; // error already surfaced via statusEl
    }
    render();
  }

  decrementBtn.addEventListener("click", () => {
    if (windowSize > MIN_WINDOW) {
      windowSize--;
      render();
    }
  });

  incrementBtn.addEventListener("click", () => {
    if (windowSize < MAX_WINDOW) {
      windowSize++;
      render();
    }
  });

  fromSelect.addEventListener("change", () => {
    intervalFrom = Number(fromSelect.value);
    render();
  });

  toSelect.addEventListener("change", () => {
    intervalTo = Number(toSelect.value);
    render();
  });

  resetBtn.addEventListener("click", () => {
    intervalFrom = 0;
    intervalTo = 24;
    fromSelect.value = intervalFrom;
    toSelect.value = intervalTo;
    render();
  });

  tabToday.addEventListener("click", () => {
    activeTab = "today";
    render();
    refresh();
  });

  tabTomorrow.addEventListener("click", () => {
    activeTab = "tomorrow";
    render();
    refresh();
  });

  // Coming back to an open page: move the current hour and countdown along.
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") refresh();
  });

  await refresh();
}

main();
