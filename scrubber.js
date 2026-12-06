(() => {
	"use strict";

	const KEY = "spotify-liked-csv:checkpoint:v1";
	const VERSION = 5;
	const CONFIG = {
		tick: 100,
		songsPerSecond: 40,
		maxStall: 15000,
		missingChain: 5,
	};

	if (
		location.hostname !== "open.spotify.com" ||
		!/^\/collection\/tracks\/?$/.test(location.pathname)
	) {
		console.error("Open https://open.spotify.com/collection/tracks first.");
		return;
	}

	const existing = window.spotifyLikedCSV;

	if (existing?.resume && existing.version !== VERSION) {
		existing.pause();
		console.info("Old script paused. Reload and paste this replacement. Saved data is retained.");
		return;
	}

	if (existing?.running) {
		console.info("Already running.", existing.status());
		return;
	}

	if (existing?.resume) {
		existing.resume();
		return;
	}

	const text = node => node?.textContent?.trim() || "";
	const positive = value =>
		Number.isSafeInteger(Number(value)) && Number(value) > 0
			? Number(value)
			: null;

	const MISSING = "[MISSING]";
	const fields = {
		song: "Song Name",
		artist: "Artist Name",
		album: "Album Name",
		dateAdded: "Date Added",
	};

	let saved = null;
	let storageOK = true;
	let raw = null;

	try {
		raw = localStorage.getItem(KEY);
	} catch (error) {
		storageOK = false;
		console.warn("Storage unavailable. Crash recovery may not work.", error);
	}

	try {
		if (raw) {
			saved = JSON.parse(raw);

			if (
				![1, 2, 3, 4, 5].includes(saved.version) ||
				!positive(saved.target) ||
				!Array.isArray(saved.rows) ||
				saved.rows.some(row =>
					!positive(row.number) ||
					row.number > saved.target ||
					![row.song, row.artist, row.album, row.identity]
						.every(value => typeof value === "string") ||
					(row.dateAdded !== undefined &&
						typeof row.dateAdded !== "string")
				)
			) {
				throw new Error("Invalid checkpoint");
			}
		}
	} catch (error) {
		console.error(
			"Invalid checkpoint. To discard it, run " +
			"localStorage.removeItem('" + KEY + "'), then paste again.",
			error
		);
		return;
	}

	const answer = saved
		? String(saved.target)
		: prompt("Exact number of Liked Songs?", "4743");

	if (answer === null) return;

	const target = positive(answer.replace(/,/g, "").trim());

	if (!target) {
		console.error("Enter a positive whole number.");
		return;
	}

	const songs = new Map(
		(saved?.rows || []).map(row => [row.number, row])
	);

	// Artists from older versions must be rechecked before export.
	const exportValue = (row, key) =>
		key === "artist" && row.readerVersion !== VERSION
			? MISSING
			: row[key] || MISSING;

	const missingFields = row =>
		Object.keys(fields)
			.filter(key => exportValue(row, key) === MISSING)
			.map(key => fields[key]);

	const checkedCount = () =>
		Array.from(songs.values())
			.filter(row => row.readerVersion === VERSION).length;

	const missingCount = () =>
		Array.from(songs.values())
			.filter(row =>
				row.readerVersion === VERSION &&
				missingFields(row).length
			).length;

	let running = false;
	let complete = false;
	let task = null;
	let scroller;
	let list;
	let ariaOffset;
	let titleColumn;
	let artistColumn;
	let albumColumn;
	let dateColumn;

	let dirty = false;
	let lastSave = 0;
	let lastReport = 0;
	let lastError = null;
	let outputURL;
	let outputLink;
	let persistedCount = checkedCount();

	let mode = "Starting";
	let highest = 0;
	let latest = "";
	let rate = 0;
	let samples = [];

	let speed = Math.max(
		2,
		Math.min(40, Number(saved?.speed) || CONFIG.songsPerSecond)
	);

	let retryAt = Number(saved?.retryAt) || 0;
	let throttleLevel = Number(saved?.throttleLevel) || 0;
	let throttlePending = false;
	let observer;

	// Observe existing page traffic without making network requests.
	try {
		if (typeof PerformanceObserver !== "undefined") {
			observer = new PerformanceObserver(entries => {
				if (entries.getEntries().some(entry =>
					entry.responseStatus === 429 &&
					/^https:\/\/(?:[^/]+\.)?spotify\.com\//i.test(entry.name)
				)) {
					throttlePending = true;
				}
			});

			observer.observe({ type: "resource", buffered: false });
		}
	} catch {}

	function throttled() {
		const main = document.querySelector("main") || document;

		return throttlePending || Array.from(
			main.querySelectorAll('[role="alert"], [data-testid*="error"]')
		).some(node =>
			/\b429\b|too many requests|rate.?limit|try again later/i.test(text(node))
		);
	}

	const hud = document.createElement("div");
	hud.style.cssText =
		"position:fixed;top:16px;right:16px;z-index:2147483647;" +
		"width:360px;max-width:80vw;padding:14px 18px;" +
		"border:1px solid #1ed760;border-radius:10px;background:#101010ed;" +
		"color:#fff;font:13px/1.6 system-ui;white-space:pre-line;" +
		"pointer-events:none;box-shadow:0 4px 24px #0008";
	document.body.appendChild(hud);

	function firstPending() {
		let number = 1;
		while (songs.get(number)?.readerVersion === VERSION) number++;
		return number;
	}

	function checkpoint(force = false) {
		if (!force && (!dirty || Date.now() - lastSave < 1000)) return;

		try {
			localStorage.setItem(KEY, JSON.stringify({
				version: VERSION,
				target,
				nextSong: firstPending(),
				savedAt: new Date().toISOString(),
				speed,
				retryAt,
				throttleLevel,
				rows: Array.from(songs.values()),
			}));

			storageOK = true;
			dirty = false;
			lastSave = Date.now();
			persistedCount = checkedCount();
		} catch (error) {
			if (storageOK) {
				console.warn(
					"Checkpoint storage is full/unavailable. Use spotifyLikedCSV.download().",
					error
				);
			}
			storageOK = false;
			lastSave = Date.now();
		}
	}

	function status() {
		return {
			running,
			complete,
			collected: checkedCount(),
			metadataSaved: songs.size,
			unverifiedRows: songs.size - checkedCount(),
			expected: target,
			nextSong: firstPending() <= target ? firstPending() : null,
			mode,
			scannedThrough: highest,
			songsPerSecond: Number(rate.toFixed(1)),
			missingMetadataRows: missingCount(),
			targetSpeed: speed,
			retryAt: retryAt || null,
			checkpointSaved: storageOK,
			checkpointedSongs: persistedCount,
			lastError,
		};
	}

	function progress(force = false) {
		const now = Date.now();
		const count = checkedCount();

		if (
			!force &&
			samples.length &&
			now - samples[samples.length - 1][0] < 250 &&
			now - lastReport < 1000
		) return;

		samples.push([now, count]);

		while (samples.length > 2 && samples[1][0] < now - 5000) {
			samples.shift();
		}

		rate = Math.max(
			0,
			(count - samples[0][1]) * 1000 /
				Math.max(1, now - samples[0][0])
		);

		const remaining = rate > 0
			? Math.ceil((target - count) / rate)
			: null;

		const eta = remaining === null
			? "calculating"
			: `${Math.floor(remaining / 60)}m ${remaining % 60}s`;

		hud.textContent =
			`${mode}: ${count.toLocaleString()} / ${target.toLocaleString()} ` +
			`(${(100 * count / target).toFixed(1)}%)\n` +
			`${rate.toFixed(1)} songs/sec | ETA ${eta}\n` +
			`Scanned through #${highest}\n` +
			`${missingCount()} checked rows need manual fixes\n` +
			(storageOK
				? `Checkpoint: ${persistedCount.toLocaleString()} checked rows`
				: "CHECKPOINT UNAVAILABLE: use download()") +
			(latest ? `\n${latest.slice(0, 140)}` : "");

		if (force || now - lastReport >= 1000) {
			console.info(
				`[Spotify CSV] ${mode}: ${count}/${target} | ` +
				`${rate.toFixed(1)} songs/sec | ` +
				`${missingCount()} rows need manual fixes | scanned #${highest}`
			);
			lastReport = now;
		}
	}

	async function wait(ms) {
		const until = Date.now() + ms;

		while (running && Date.now() < until) {
			progress();
			await new Promise(resolve =>
				setTimeout(resolve, Math.min(250, until - Date.now()))
			);
		}
	}

	function getRows() {
		const preferred = Array.from(
			list.querySelectorAll('[data-testid="tracklist-row"]')
		);

		return preferred.length
			? preferred
			: Array.from(
				list.querySelectorAll('[role="row"][aria-rowindex]')
			).filter(row => !row.querySelector('[role="columnheader"]'));
	}

	function rawIndex(row) {
		const indexed = row.hasAttribute("aria-rowindex")
			? row
			: row.closest("[aria-rowindex]");

		return positive(indexed?.getAttribute("aria-rowindex"));
	}

	function printedIndex(row) {
		const value = text(
			row.querySelector('[aria-colindex="1"]')
		).replace(/[,\s]/g, "");

		return /^\d+$/.test(value) ? positive(value) : null;
	}

	function columnIndex(node) {
		return positive(
			node?.getAttribute("aria-colindex") ||
			node?.closest("[aria-colindex]")?.getAttribute("aria-colindex")
		);
	}

	function findColumn(pattern) {
		const headers = list.querySelectorAll(
			'[role="columnheader"], ' +
			'[role="row"][aria-rowindex="1"] [aria-colindex]'
		);

		for (const header of headers) {
			const labels = [
				text(header),
				header.getAttribute("aria-label"),
				header.getAttribute("title"),
			].filter(Boolean);

			if (labels.some(label => pattern.test(label.trim()))) {
				const index = columnIndex(header);
				if (index) return index;
			}
		}

		return null;
	}

	function collect() {
		const rows = getRows();

		titleColumn ||= findColumn(/^(?:sort by\s+)?title$/i);
		artistColumn ||= findColumn(/^(?:sort by\s+)?artists?$/i);

		if (!dateColumn) {
			const header = Array.from(
				list.querySelectorAll('[role="columnheader"]')
			).find(node =>
				/date\s+added|added\s+(?:on|at)/i.test([
					text(node),
					node.getAttribute("aria-label"),
					node.getAttribute("title"),
				].filter(Boolean).join(" "))
			);

			dateColumn = columnIndex(header);

			if (!dateColumn) {
				const time = rows
					.map(row => row.querySelector("time[datetime]"))
					.find(Boolean);

				dateColumn = columnIndex(time?.closest("[aria-colindex]"));
			}
		}

		if (!albumColumn) {
			const header = Array.from(
				list.querySelectorAll('[role="columnheader"]')
			).find(node =>
				text(node).normalize("NFKD")
					.replace(/[\u0300-\u036f]/g, "")
					.toLowerCase() === "album"
			);

			albumColumn = columnIndex(header);
		}

		for (const row of rows) {
			const printed = printedIndex(row);
			const raw = rawIndex(row);

			if (printed && raw) ariaOffset = raw - printed;

			const link = row.querySelector('a[href*="/album/"]');
			if (link) albumColumn = columnIndex(link) || albumColumn;
		}

		if (ariaOffset === undefined && scroller.scrollTop <= 1) {
			const indices = rows.map(rawIndex).filter(Boolean);
			if (indices.length) ariaOffset = Math.min(...indices) - 1;
		}

		let changed = false;
		const visible = [];

		for (const row of rows) {
			const raw = rawIndex(row);
			const number = printedIndex(row) || (
				raw && ariaOffset !== undefined ? raw - ariaOffset : null
			);

			if (positive(number) && number <= target) {
				visible.push({ number, element: row });
			}
		}

		visible.sort((a, b) => a.number - b.number);

		const byNumber = new Map(
			visible.map(position => [position.number, position.element])
		);

		let chainStart = null;
		let chainLength = 0;

		for (
			let n = visible[0]?.number - 1;
			n >= 1 && chainLength < CONFIG.missingChain - 1;
			n--
		) {
			const previous = songs.get(n);

			if (
				previous?.readerVersion !== VERSION ||
				!missingFields(previous).length
			) break;

			chainStart = n;
			chainLength++;
		}

		for (
			let number = visible[0]?.number;
			number <= (visible[visible.length - 1]?.number ?? -1);
			number++
		) {
			const row = byNumber.get(number);
			const previous = songs.get(number);

			const titleCell = row?.querySelector(
				`[aria-colindex="${titleColumn || 2}"]`
			);

			const titleLink = row?.querySelector(
				'[data-testid="internal-track-link"], a[href*="/track/"]'
			);

			const song = text(
				titleLink?.querySelector(
					'[data-testid="track-name"], [dir="auto"]'
				) || titleLink
			) || text(
				titleCell?.querySelector(
					'[data-testid="track-name"], [dir="auto"]'
				)
			);

			const artistCell = artistColumn
				? row?.querySelector(`[aria-colindex="${artistColumn}"]`)
				: null;

			const artists = [...new Set(
				Array.from(
					(artistCell || row)
						?.querySelectorAll('a[href*="/artist/"]') || []
				).map(text).filter(Boolean)
			)];

			// Artist text comes from Artist elements, never Title leftovers.
			const artist =
				artists.join("; ") ||
				text(artistCell) ||
				text(row?.querySelector('[data-testid="track-artists"]'));

			const album = text(
				row?.querySelector('a[href*="/album/"]')
			) || (
				albumColumn
					? text(row?.querySelector(`[aria-colindex="${albumColumn}"]`))
					: ""
			);

			const dateCell = dateColumn
				? row?.querySelector(`[aria-colindex="${dateColumn}"]`)
				: null;

			const dateAdded =
				dateCell?.querySelector("time[datetime], [datetime]")
					?.getAttribute("datetime") ||
				dateCell?.getAttribute("title") ||
				dateCell?.querySelector("[title]")?.getAttribute("title") ||
				text(dateCell);

			let previousHref = "";

			try {
				previousHref = JSON.parse(previous?.identity || "[]")[0] || "";
			} catch {}

			const href = titleLink?.getAttribute("href") || "";
			const trackID = value => value.match(/\/track\/([^/?#]+)/)?.[1];

			if (
				trackID(previousHref) &&
				trackID(href) &&
				trackID(previousHref) !== trackID(href)
			) {
				throw new Error(
					`Song ${number} changed. Restore the original library ` +
					"and sort order before resuming."
				);
			}

			const record = { number };

			for (const [key, value] of Object.entries({
				song,
				artist,
				album,
				dateAdded,
			})) {
				const trustedPrevious =
					key !== "artist" ||
					previous?.readerVersion === VERSION;

				record[key] = value ||
					(trustedPrevious && previous?.[key] !== MISSING
						? previous?.[key]
						: "") ||
					MISSING;
			}

			record.readerVersion = VERSION;
			record.identity = JSON.stringify([
				href || previousHref,
				record.song,
				record.artist,
				record.album,
			]);

			if (!previous || JSON.stringify(record) !== JSON.stringify(previous)) {
				songs.set(number, record);
				latest = `${number}. ${record.song} — ${record.artist}`;
				changed = true;
			}

			if (missingFields(record).length) {
				chainStart ??= number;
				chainLength++;
			} else {
				chainStart = null;
				chainLength = 0;
			}

			if (chainLength >= CONFIG.missingChain) {
				visible.chain = { start: chainStart, end: number };
				break;
			}
		}

		if (changed) dirty = true;
		checkpoint();
		return visible;
	}

	function findList() {
		const main = document.querySelector("main") ||
			document.querySelector('[data-testid="main-view"]') ||
			document;

		const seed = main.querySelector(
			'[data-testid="playlist-tracklist"] [data-testid="tracklist-row"], ' +
			'[data-testid="tracklist-row"]'
		);

		if (!seed) return false;

		list = seed.closest('[data-testid="playlist-tracklist"]') ||
			seed.closest('[role="grid"], [role="table"]');

		if (!list) throw new Error("Cannot identify Spotify's song table.");

		for (
			let parent = seed.parentElement;
			parent;
			parent = parent.parentElement
		) {
			if (
				parent.clientHeight > 0 &&
				parent.scrollHeight > parent.clientHeight + 1 &&
				/(auto|scroll|overlay)/.test(getComputedStyle(parent).overflowY)
			) {
				scroller = parent;
				break;
			}
		}

		scroller ||= document.scrollingElement;

		if (!scroller?.clientHeight) {
			throw new Error("Cannot find the song list's scrolling area.");
		}

		return true;
	}

	function moveTo(top) {
		scroller.scrollTo({ top: Math.max(0, top), behavior: "instant" });
	}

	function csvCell(value) {
		let content = String(value);

		if (/^[\s\uFEFF]*[=+@-]/u.test(content)) {
			content = "'" + content;
		}

		return '"' + content.replace(/"/g, '""') + '"';
	}

	function download(click = true) {
		if (!songs.size) return console.info("No rows collected yet.");

		const rows = Array.from(songs.values())
			.sort((a, b) => a.number - b.number);

		const csv = "\uFEFF" + [
			[
				"Song Number",
				"Song Name",
				"Artist Name",
				"Album Name",
				"Date Added",
				"Missing Fields",
			],
			...rows.map(row => [
				row.number,
				...Object.keys(fields).map(key => exportValue(row, key)),
				missingFields(row).join("; "),
			]),
		].map(row => row.map(csvCell).join(",")).join("\r\n") + "\r\n";

		if (outputURL) URL.revokeObjectURL(outputURL);
		outputLink?.remove();

		outputURL = URL.createObjectURL(
			new Blob([csv], { type: "text/csv;charset=utf-8" })
		);

		const suffix = complete
			? missingCount() ? "-WITH-MISSING" : ""
			: "-PARTIAL";

		outputLink = document.createElement("a");
		outputLink.href = outputURL;
		outputLink.download = `spotify-liked-songs-${rows.length}${suffix}.csv`;
		outputLink.textContent =
			`Download ${rows.length.toLocaleString()} rows${complete ? "" : " (partial)"}`;
		outputLink.style.cssText =
			"position:fixed;bottom:100px;right:24px;z-index:2147483647;" +
			"padding:14px 18px;border-radius:8px;background:#1ed760;color:#000;" +
			"font:600 14px system-ui;text-decoration:none;box-shadow:0 2px 12px #0008";

		document.body.appendChild(outputLink);
		if (click) outputLink.click();

		return { rows: rows.length, complete, missingRows: missingCount() };
	}

	async function run() {
		if (running) return;

		running = true;
		complete = false;
		lastError = null;

		let initialized = false;
		let resumeSeek = true;
		let lastProgress = Date.now();
		let previousCount = checkedCount();

		samples = [[Date.now(), previousCount]];
		mode = "Finding song list";
		progress(true);

		try {
			while (running) {
				if (!/^\/collection\/tracks\/?$/.test(location.pathname)) {
					throw new Error("Return to Liked Songs before resuming.");
				}

				if (
					document.visibilityState === "hidden" ||
					navigator.onLine === false
				) {
					mode = "Paused: keep Spotify visible and online";
					lastProgress = Date.now();
					await wait(500);
					continue;
				}

				if (Date.now() < retryAt) {
					mode = `Throttling cooldown: ${Math.ceil((retryAt - Date.now()) / 1000)}s left`;
					lastProgress = Date.now();
					await wait(1000);
					continue;
				}

				if (throttled()) {
					throttlePending = false;
					throttleLevel++;
					speed = Math.max(2, Math.min(speed, 20) / 2);

					retryAt = Date.now() + Math.min(
						900000,
						120000 * 2 ** Math.min(throttleLevel - 1, 3)
					);

					checkpoint(true);
					continue;
				}

				let visible;

				if (!initialized) {
					scroller = null;

					if (findList()) {
						moveTo(0);
						await wait(250);

						if (!running) break;

						visible = collect();
						initialized = visible.length > 0;
					}
				} else if (!list.isConnected || !scroller.isConnected) {
					initialized = false;
					continue;
				} else {
					visible = collect();
				}

				if (visible?.chain) {
					mode =
						`Checking missing chain #${visible.chain.start}–${visible.chain.end}`;

					await wait(1000);

					if (!running) break;
					if (throttled()) continue;

					visible = collect();

					if (visible.chain) {
						throw new Error(
							`Stopped after ${CONFIG.missingChain} consecutive incomplete ` +
							`rows (#${visible.chain.start}–${visible.chain.end}). ` +
							"Missing fields are marked in the CSV. " +
							"Remaining unseen rows were not filled in."
						);
					}
				}

				if (checkedCount() > previousCount) {
					lastProgress = Date.now();
					previousCount = checkedCount();
				}

				const gap = firstPending();

				if (gap > target) {
					complete = true;
					highest = target;
					break;
				}

				if (visible?.length) {
					const first = visible[0];
					const last = visible[visible.length - 1];
					const firstRect = first.element.getBoundingClientRect();
					const lastRect = last.element.getBoundingClientRect();

					const height = Math.max(
						16,
						visible.length > 1
							? (lastRect.top - firstRect.top) /
								(last.number - first.number)
							: firstRect.height || 56
					);

					const top = scroller.getBoundingClientRect().top;
					const before = scroller.scrollTop;

					highest = Math.max(highest, last.number);

					if (
						(resumeSeek && gap > last.number + 50) ||
						highest >= target
					) {
						mode = `Seeking unvisited song #${gap}`;

						moveTo(
							before + firstRect.top - top +
							(gap - first.number) * height - 80
						);

						resumeSeek = false;
					} else {
						mode = "Scanning; isolated missing fields are marked";

						const step = Math.min(
							scroller.clientHeight * 0.65,
							height * speed * CONFIG.tick / 1000
						);

						const available =
							lastRect.top + (lastRect.height || height) -
							top - height * 2;

						if (available > 0) {
							moveTo(before + Math.min(step, available));
						}
					}
				} else {
					mode = "Waiting for Spotify to render rows";
				}

				if (Date.now() - lastProgress > CONFIG.maxStall) {
					throw new Error(
						"No new rows for 15 seconds. " +
						"Stopped safely without filling the unseen remainder."
					);
				}

				progress();
				await wait(CONFIG.tick);
			}
		} catch (error) {
			lastError = error.message || String(error);
			console.error(lastError);
		} finally {
			running = false;

			mode = complete
				? `Finished (${missingCount()} rows need manual fixes)`
				: lastError
					? "Stopped: " + lastError
					: "Paused";

			checkpoint(true);
			progress(true);

			try {
				download(complete || Boolean(lastError));
			} catch (error) {
				console.error(
					"Run spotifyLikedCSV.download() to retry the download.",
					error
				);
			}

			console.info(
				"Progress saved. Check Missing Fields in the CSV. " +
				"Use spotifyLikedCSV.status() for details.",
				status()
			);
		}
	}

	function start() {
		if (!task) {
			task = run().finally(() => {
				task = null;
			});
		}
		return task;
	}

	window.spotifyLikedCSV = {
		version: VERSION,

		get running() {
			return running;
		},

		status,

		pause() {
			running = false;
			checkpoint(true);
		},

		resume() {
			return task && !running ? task.then(start) : start();
		},

		download() {
			return download(true);
		},

		reset() {
			if (task) {
				console.info("Pause first and wait for the saved message.");
				return;
			}

			try {
				localStorage.removeItem(KEY);
			} catch (error) {
				console.error("Could not delete checkpoint.", error);
				return;
			}

			window.removeEventListener("pagehide", checkpoint);
			observer?.disconnect();

			if (outputURL) URL.revokeObjectURL(outputURL);
			outputLink?.remove();
			hud.remove();

			delete window.spotifyLikedCSV;
			console.info("Checkpoint deleted. Paste the script again to start fresh.");
		},
	};

	window.addEventListener("pagehide", checkpoint);
	void start();
})();
