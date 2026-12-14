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

// Hour ranges to search, as [start, end) indexes into a timeline where 0 is
// today 00:00 and 24 is tomorrow 00:00. "to" <= "from" means the interval
// crosses midnight; for today that includes the tail of last night's interval.
function intervalRanges(from, to, dayOffset) {
  if (to > from) return [[dayOffset + from, dayOffset + to]];
  const tonight = [dayOffset + from, dayOffset + 24 + to];
  return dayOffset === 0 ? [[0, to], tonight] : [tonight];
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

function buildHourlyArray(entries, dateKey) {
  const hours = new Array(24).fill(null);
  for (const entry of entries) {
    const d = new Date(entry.date);
    if (localDateKey(d) !== dateKey) continue;
    const h = localHour(d);
    hours[h] = entry.price.total;
  }
  return hours;
}

function isComplete(hours) {
  return hours.every((v) => v !== null);
}

let priceCache = null; // { entries, fetchedAt }
let lastFailure = null; // { error, failedAt }
let pendingFetch = null;

function isCacheStale(now) {
  if (!priceCache) return true;
  const { entries, fetchedAt } = priceCache;
  if (localDateKey(now) !== localDateKey(new Date(fetchedAt))) return true;
  const tomorrow = new Date(now.getTime() + 24 * 3600 * 1000);
  const complete = [now, tomorrow].every((d) => isComplete(buildHourlyArray(entries, localDateKey(d))));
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

function renderStats(prefix, stats) {
  document.getElementById(`${prefix}-min-value`).textContent = formatPrice(stats.min.price);
  document.getElementById(`${prefix}-min-hour`).textContent = `kl. ${pad(stats.min.hour)}`;
  document.getElementById(`${prefix}-max-value`).textContent = formatPrice(stats.max.price);
  document.getElementById(`${prefix}-max-hour`).textContent = `kl. ${pad(stats.max.hour)}`;
  const avgEl = document.getElementById(`${prefix}-avg-value`);
  avgEl.textContent = formatPrice(stats.avg);
  const level = classifyDayAverage(stats.avg);
  avgEl.parentElement.className = `stat level-${level}`;
  document.getElementById(`${prefix}-avg-level`).textContent = LEVEL_NAMES[level];
}

// rows: [{ index, price, color }], with index on the today-00:00 timeline.
function renderPriceList(listId, rows, currentHour, cheapestWindow, ranges) {
  const list = document.getElementById(listId);
  list.innerHTML = "";
  const maxPrice = Math.max(...rows.map((r) => r.price));

  rows.forEach(({ index, price, color }, position) => {
    const row = document.createElement("div");
    row.className = "price-row";
    if (index === currentHour) row.classList.add("current-hour");
    if (cheapestWindow && index >= cheapestWindow.start && index < cheapestWindow.end) {
      row.classList.add("cheapest-window");
    }
    if (ranges && !ranges.some(([start, end]) => index >= start && index < end)) {
      row.classList.add("outside-interval");
    }
    if (index === 24 && position > 0) row.classList.add("next-day-start");

    const hourEl = document.createElement("span");
    hourEl.className = "row-hour";
    hourEl.textContent = formatHourRange(index % 24, (index + 1) % 24);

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

function toRows(hours, dayOffset) {
  const colors = classifyTertiles(hours);
  return hours.map((price, i) => ({ index: dayOffset + i, price, color: colors[i] }));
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
  for (let h = 0; h < 24; h++) {
    fromSelect.add(new Option(`${pad(h)}:00`, h));
    toSelect.add(new Option(`${pad(h + 1)}:00`, h + 1));
  }
  fromSelect.value = intervalFrom;
  toSelect.value = intervalTo;

  let now, todayHours, tomorrowHours, currentHour, todayComplete, tomorrowComplete;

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

  function updateResult(windowResult, complete, dataEnd) {
    if (!complete) {
      resultEl.textContent = "";
      return;
    }

    // An overnight interval runs past the published prices until the next day's arrive.
    const lastRangeEnd = (activeTab === "today" ? 24 : 48) + intervalTo;
    const truncated = intervalTo <= intervalFrom && lastRangeEnd > dataEnd;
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
    const startsTomorrow = activeTab === "today" && start >= 24;
    const crossesMidnight = start < 24 && end > 24;
    const range = formatHourRange(start % 24, end % 24);

    resultEl.textContent = "Cheapest ";
    const windowSizeEl = document.createElement("strong");
    windowSizeEl.textContent = `${windowSize}h`;
    resultEl.appendChild(windowSizeEl);
    resultEl.append(
      ` in a row: ${startsTomorrow ? "tomorrow " : ""}${range}${crossesMidnight ? " (into tomorrow)" : ""} (`
    );
    const avgEl = document.createElement("strong");
    // Ranked against the hours of the day the window starts on.
    const startDayPrices = activeTab === "tomorrow" || start >= 24 ? tomorrowHours : todayHours;
    avgEl.className = `level-${classifyAgainst(avg, startDayPrices)}`;
    avgEl.textContent = `avg ${avg.toFixed(2)} kr/kWh`;
    resultEl.append(avgEl, ") ");
    const timeUntilEl = document.createElement("strong");
    timeUntilEl.className = "time-until";
    timeUntilEl.textContent = formatTimeUntil(start - currentHour, now);
    resultEl.appendChild(timeUntilEl);
    resultEl.append(truncatedNote);
  }

  function render() {
    now = new Date();
    windowValueEl.textContent = windowSize;
    updateStepperButtons();
    updateTabs();

    const overnight = intervalTo <= intervalFrom;
    const tomorrowRows = tomorrowComplete ? toRows(tomorrowHours, 24) : [];
    // Timeline: today followed by tomorrow (when published).
    const prices = todayComplete ? todayHours.concat(tomorrowComplete ? tomorrowHours : []) : [];

    if (todayComplete) {
      const ranges = intervalRanges(intervalFrom, intervalTo, 0);
      const todayWindow = findCheapestWindow(prices, windowSize, ranges, currentHour);
      let rows = toRows(todayHours, 0);
      if (overnight) {
        // Keep 24 rows, swapping past hours for tomorrow's so the window stays visible.
        const all = rows.concat(tomorrowRows);
        const wanted = Math.max(Math.min(currentHour, intervalTo), todayWindow ? todayWindow.end - 24 : 0);
        const first = Math.min(wanted, all.length - 24);
        rows = all.slice(first, first + 24);
      }
      renderStats("today", computeStats(todayHours));
      renderPriceList("today-list", rows, currentHour, todayWindow, isFullDay() ? null : ranges);
      if (activeTab === "today") updateResult(todayWindow, true, prices.length);
    }

    if (tomorrowComplete) {
      const ranges = intervalRanges(intervalFrom, intervalTo, 24);
      // Tomorrow's prices are only searched alongside a complete today (same timeline).
      const timeline = todayComplete ? prices : new Array(24).fill(0).concat(tomorrowHours);
      const tomorrowWindow = findCheapestWindow(timeline, windowSize, ranges);
      renderStats("tomorrow", computeStats(tomorrowHours));
      renderPriceList("tomorrow-list", tomorrowRows, null, tomorrowWindow, isFullDay() ? null : ranges);
      if (activeTab === "tomorrow") updateResult(tomorrowWindow, true, timeline.length);
    }

    if (activeTab === "today" && !todayComplete) updateResult(null, false);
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
    const tomorrowKey = localDateKey(new Date(now.getTime() + 24 * 3600 * 1000));

    todayHours = buildHourlyArray(entries, todayKey);
    tomorrowHours = buildHourlyArray(entries, tomorrowKey);
    currentHour = localHour(now);

    todayComplete = isComplete(todayHours);
    tomorrowComplete = isComplete(tomorrowHours);

    if (!todayComplete) {
      statusEl.hidden = false;
      statusEl.classList.add("error");
      statusEl.textContent = "Today's prices are incomplete or unavailable.";
    }

    if (activeTab === "tomorrow" && !tomorrowComplete) {
      activeTab = "today";
    }
    tabTomorrow.disabled = !tomorrowComplete;

    todayCheapBadge.hidden = true;
    tomorrowCheapBadge.hidden = true;
    if (todayComplete && tomorrowComplete) {
      const todayFutureMin = Math.min(...todayHours.slice(currentHour));
      const tomorrowMin = Math.min(...tomorrowHours);
      todayCheapBadge.hidden = !(todayFutureMin < tomorrowMin);
      tomorrowCheapBadge.hidden = !(tomorrowMin < todayFutureMin);
    }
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

  await refresh();
}

main();
