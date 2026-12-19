'use strict';

const NodeHelper = require('node_helper');
const request = require('request');
const axios = require('axios');

const Throttler = require("./Throttler.js");
const fs = require('fs');
const path = require('path');
const SolaredgeAPI = require("./SolaredgeAPI.js");
const SpotPrices = require("./SpotPrices.js");
const { execFile, spawn } = require('child_process');
const schedule = require('node-schedule');

const CACHE_FILE = path.join(__dirname, 'cache.json');

module.exports = NodeHelper.create({
	config: undefined,
	timerPowerFlow: undefined,
	timerStorage: undefined,
	dailyJob: undefined,
	cache: {},
	cacheTime: {},
	errors: {},
	retryTimers: {},
	retryAttempts: {},
	apiKey: undefined,
	powerFlowFetching: false,
	lastPowerFlowAttempt: 0,
	lastPresence: 0,
	updatesToday: { date: "", count: 0 },
	teslaThrottler: undefined,
	teslaTimer: undefined,
	teslaData: undefined,
	maxPower: {
		value: 0.001,
		timestamp: new Date()
	},
	productionSpan: {
		day: -1,
		firstProduction: '-',
		lastProduction: '-'
	},
	timerDiagram: undefined,
	solarEdgeApi: undefined,
	spotPrices: undefined,
	userPresenceThrottler: undefined,
	storageThrottler: undefined,


	start: function() {
		
		console.log(`node_helper ${this.name}: Starting module`);

		// Cached SolarEdge data survives restarts, so a reboot does not cost credits for data that is still recent
		try {
			if (fs.existsSync(CACHE_FILE)) {
				const saved = JSON.parse(fs.readFileSync(CACHE_FILE));
				this.cache = saved.cache || {};
				this.cacheTime = saved.cacheTime || {};
			}
		} catch (ex) {
			console.error(`Error reading cache.json: ${ex}`);
		}

		try {
			if (fs.existsSync("maxPower.json")) {
				this.maxPower = JSON.parse(fs.readFileSync("maxPower.json"));
			}
		} catch (ex)
		{
			console.error(`Error reading maxPower.json: ${ex}`);
			this.maxPower = { value: 0.001, timestamp: Date.now() };
		}
		
		this.teslaThrottler = new Throttler();
//		this.teslaThrottler.minimumTimeBetweenCalls = 60*60*1000; // Once every 60 minutes
		this.teslaThrottler.setThrottleHours(22, 6);
		this.teslaThrottler.setOverrideThrottleCallback((t, reason) => {
			// Don't throttle while charging
			return (this.teslaData && this.teslaData.chargingState=="Charging");
		});
		// this.teslaThrottler.logThrottlingConditions();

		this.userPresenceThrottler = new Throttler();
		this.userPresenceThrottler.minimumTimeBetweenCalls = 5*60*1000; // Once every 5 minutes

		this.storageThrottler = new Throttler();
		this.storageThrottler.setThrottleHours(23, 5);

		console.log(`node_helper ${this.name}: Started module`);
	},
	
	socketNotificationReceived: async function(notification, payload)	{
		switch (notification) {
			case "ENERGYCONFIG":
				if (this.config) {
					console.log(`node_helper ${this.name}: Re-configuring module`);
					if (this.timerPowerFlow)
						clearInterval(this.timerPowerFlow);
					if (this.timerStorage)
						clearInterval(this.timerStorage);
					if (this.dailyJob)
						this.dailyJob.cancel();
					if (this.teslaTimer)
						clearInterval(this.teslaTimer);
				}

				this.config = payload;
				this.lastPresence = Date.now(); // a module that just connected is being looked at
				
				this.setupSolarEdgeApi();

				this.setupTeslaApi();

				// Re-send cached data on reconfiguration (e.g. browser reload) to save API credits,
				// unless it is outdated. Errors that occurred before are replayed as well, since new clients have not seen them.
				const sameDay = (t) => t && new Date(t).toDateString() === new Date().toDateString();
				const useCache = (source, fresh, notification, refetch) => {
					if (this.cache[source] && fresh) {
						this.sendSocketNotification(notification, this.cache[source]);
						if (this.errors[source])
							this.sendSocketNotification("PVERROR", { source: source, message: this.errors[source] });
						return Promise.resolve();
					}
					return refetch();
				};

				// Spot prices are set up in the background: without network they retry for minutes and must not delay the SolarEdge data
				this.setupSpotPricesAsync();

				useCache("siteDetails", sameDay(this.cacheTime.siteDetails), "SITEDETAILS", () => this.fetchSiteDetailsAsync());

				// Always show what we have, then update if it is old enough (see requestPowerFlowUpdate)
				if (this.cache.powerflow) {
					this.sendSocketNotification("POWERFLOW", this.cache.powerflow);
					if (this.errors.powerflow)
						this.sendSocketNotification("PVERROR", { source: "powerflow", message: this.errors.powerflow });
				}
				this.requestPowerFlowUpdate("config");
				useCache("production", sameDay(this.cacheTime.production), "PRODUCTION", () => this.fetchProductionAsync());
				useCache("autarchy", sameDay(this.cacheTime.autarchy), "AUTARCHY", () => this.fetchAutarchyAsync());
				
				this.teslaThrottler.forceExecute(() => this.fetchTeslaChargeAsync());
				break;


			case "GETSTORAGEDATA":
				console.log(`node_helper ${this.name}: GETSTORAGEDATA`);
				await this.fetchStorageDataAsync();
				break;


			case "GETSPOTPRICES": // payload: boolean - whether to update prices
				console.log(`node_helper ${this.name}: GETSPOTPRICES Update: ${payload}`);
				if (payload && payload===true) {
					try {
						await this.updateSpotPricesAsync();
					} catch (error) {
						console.error(`Error updating spot prices: ${error}`);
					}
				}
				this.sendSpotPrices();
				break;

			case "GETSITEDETAILS":
				console.log(`node_helper ${this.name}: GETSITEDETAILS`);
				await this.fetchSiteDetailsAsync();
				break;

			case "GETAUTARCHY":
				console.log(`node_helper ${this.name}: GETAUTARCHY`);
				await this.fetchAutarchyAsync();
				break;

			case "GETTESLACHARGE": // payload: boolean - whether to wake up Tesla
				console.log(`node_helper ${this.name}: GETTESLACHARGE`);
				this.teslaThrottler.execute(async() => await this.fetchTeslaChargeAsync(payload),
											(r) => console.error("TeslaCharge update throttled:"+r));
				break;

			case "USER_PRESENCE":
				console.log(`node_helper ${this.name}: USER_PRESENCE ${payload}`);
				if (payload) // User is present
				{
					this.lastPresence = Date.now();
					this.requestPowerFlowUpdate("presence");
					this.userPresenceThrottler.execute( async () => await this.sendSpotPrices(),
														(r) => console.error("User presence spot price update throttled:"+r)
													);
				}
				break;
		}
	},

	/**
	 * Setup SolarEdge API: create instance, setup periodic storage data fetch
	 */
	setupSolarEdgeApi: function() {
		try {
			// Keep the instance across browser reloads: it holds the storage data collected so far and the credit counter
			const apiKey = JSON.stringify([this.config.siteId, this.config.accessToken, this.config.refreshToken,
										   this.config.clientId, this.config.clientSecret, this.config.creditResetDay]);
			if (!this.solarEdgeApi || this.apiKey !== apiKey) {
				console.log(`node_helper ${this.name}: Creating SolaredgeAPI instance`);
				this.solarEdgeApi = new SolaredgeAPI(this.config.siteId,
													 this.config.accessToken,
													 this.config.refreshToken,
													 this.config.clientId,
													 this.config.clientSecret,
													 { creditResetDay: this.config.creditResetDay });
				this.apiKey = apiKey;
			}

			// Power flow updates are triggered by presence (see requestPowerFlowUpdate).
			// Optionally also on a timer during the active hours, e.g. to keep the data fresh without anyone around.
			if (this.config.heartbeat > 0) {
				this.timerPowerFlow = setInterval(() => {
					if (this.isActiveTime())
						this.requestPowerFlowUpdate("heartbeat");
				}, this.config.heartbeat);
				console.log(`node_helper ${this.name}: heartbeat every ${this.config.heartbeat} ms during active hours`);
			}
			// Production, autarchy and site details once a day, shortly after midnight
			this.dailyJob = schedule.scheduleJob('10 0 * * *', () => {
				this.fetchSiteDetailsAsync();
				this.fetchProductionAsync();
				this.fetchAutarchyAsync();
			});

			// Send storage data to the module every 15 minutes (served from the power flow data, costs no credits)
			this.timerStorage = setInterval(async () => {
				console.log(`node_helper ${this.name}: Scheduled job: Fetching storage data at ${new Date().toLocaleTimeString()}`);
				this.storageThrottler.execute( async () => { await this.fetchStorageDataAsync(); },
											   (r) => console.error(`fetchStorageDataAsync() throttled due to ${r}`)
				);
			}, 15*60*1000);
		} catch (error) {
			console.error(`Error creating SolaredgeAPI instance: ${error}`);
		}
	},

	/**
	 * Setup Tesla API: setup periodic charge status fetch
	 */
	setupTeslaApi: function() {
		this.teslaTimer = setInterval(() => {
			this.teslaThrottler.execute( () => this.fetchTeslaChargeAsync(),
										 (r) => console.log("TeslaCharge update throttled:"+r));
		}, 5*60*1000);

		this.fetchTeslaChargeAsync();
	},

	/**
	 * Setup spot prices: create instance, fetch initial data, setup periodic update
	 */
	setupSpotPricesAsync: async function() {
		try {
			console.log("Creating SpotPrices instance");
			this.spotPrices = new SpotPrices();

			if (!this.spotPrices.hasData ||
				this.spotPrices.maxDate < new Date()) // No prices for today
			{
				console.log("Fetching spot prices (no prices for today)");
				await this.updateSpotPricesAsync();
				await this.sendSpotPrices();
			}

			// Day-ahead prices are published around 13:00 (auction results ~12:45). From then on, check every
			// 10 minutes until tomorrow's prices are there. The API is free, so no need to be stingy.
			const checkTomorrow = async () => {
				if (this.checkingTomorrow || this.spotPrices.hasTomorrowsPrices) return;
				this.checkingTomorrow = true;
				try {
					console.log("Checking for tomorrow's spot prices at " + new Date().toLocaleTimeString());
					await this.updateSpotPricesAsync(2);
					await this.sendSpotPrices();
				} finally {
					this.checkingTomorrow = false;
				}
			};
			schedule.scheduleJob('*/10 13-18 * * *', checkTomorrow);
			if (new Date().getHours() >= 13)
				checkTomorrow(); // e.g. after a restart
			
			// send spot prices to module every 15 minutes - cheap since we do caching
			setInterval(async () => {
				await this.sendSpotPrices();
			}, 15*60*1000);

		} catch(error) {
			console.error(`Request for spotPrice returned error  ${error}`);
		}
	},

	isActiveTime: function() {
		const toMinutes = (s) => { const [h, m] = s.split(":").map(Number); return h*60 + (m || 0); };
		const now = new Date();
		const minutes = now.getHours()*60 + now.getMinutes();
		return minutes >= toMinutes(this.config.activeFrom || "06:00") &&
			   minutes <= toMinutes(this.config.activeUntil || "21:30");
	},

	reportError: function(source, err) {
		// AggregateError (several failed connection attempts) has no message of its own, so list the causes
		var text = `${err}`;
		const causes = (err.errors || []).map(e => e.code || e.message).filter(Boolean);
		if (err.code || causes.length)
			text += ` (${[err.code, ...new Set(causes)].filter(Boolean).join(", ")})`;
		console.error(`Error fetching ${source}: ${text}`, err.errors || "");
		this.errors[source] = text;
		this.sendSocketNotification("PVERROR", { source: source, message: text });
	},

	// Retry a failed fetch later: daily fetches every 30 minutes, others with the given delays
	retryLater: function(source, fn, delays = [30*60*1000]) {
		if (this.retryTimers[source]) return;
		const attempt = this.retryAttempts[source] || 0;
		if (attempt >= delays.length && delays.length > 1) { // give up, the regular schedule takes over
			delete this.retryAttempts[source];
			return;
		}
		const delay = delays[Math.min(attempt, delays.length-1)];
		this.retryAttempts[source] = attempt + 1;
		this.retryTimers[source] = setTimeout(() => {
			delete this.retryTimers[source];
			fn();
		}, delay);
	},

	succeeded: function(source, data) {
		this.cache[source] = data;
		this.cacheTime[source] = Date.now();
		delete this.errors[source];
		delete this.retryAttempts[source];

		try {
			fs.writeFileSync(CACHE_FILE, JSON.stringify({ cache: this.cache, cacheTime: this.cacheTime }));
		} catch (ex) {
			console.error(`Error writing cache.json: ${ex}`);
		}
	},

	/**
	 * Minimum age of the power flow data before it is fetched again. SolarEdge only publishes new data
	 * every 15 minutes, so asking more often returns the same values and wastes credits.
	 * The age is stretched if the credits are being used up faster than the budget allows.
	 */
	minPowerFlowAge: function() {
		const toMinutes = (s) => { const [h, m] = s.split(":").map(Number); return h*60 + (m || 0); };
		const now = new Date();
		const minutes = now.getHours()*60 + now.getMinutes();
		const evening = minutes >= toMinutes(this.config.eveningFrom || "18:00");
		const base = evening ? (this.config.minAgeEvening || 30*60*1000) : (this.config.minAgeDay || 15*60*1000);

		const usage = this.solarEdgeApi.creditUsage;
		const budget = this.config.creditBudget || 1850;
		const elapsed = (now - usage.periodStart) / 86400000;
		const total = (usage.periodEnd - usage.periodStart) / 86400000;
		var pressure = 1;
		if (elapsed >= 3) { // too little data to project before that
			pressure = Math.max(1, (usage.used / elapsed * total) / budget);
		}

		return base * pressure;
	},

	/**
	 * Fetch the power flow if the data is old enough. Called when someone is present or the module connects.
	 * @param {string} reason Only used for logging
	 */
	requestPowerFlowUpdate: function(reason) {
		if (!this.config || !this.solarEdgeApi) return;

		const now = Date.now();
		if (this.powerFlowFetching) return;
		if (now - this.lastPowerFlowAttempt < 45*1000) return; // after a failure, do not hammer the API

		const hasCache = !!this.cache.powerflow;
		const age = now - (this.cacheTime.powerflow || 0);

		if (hasCache) {
			const minAge = this.minPowerFlowAge();
			if (age < minAge) {
				console.log(`node_helper ${this.name}: PowerFlow update (${reason}) skipped, data is ${Math.round(age/60000)} min old (minimum ${Math.round(minAge/60000)} min)`);
				return;
			}

			const usage = this.solarEdgeApi.creditUsage;
			if (usage.used >= (this.config.creditBudget || 1850)) {
				console.error(`node_helper ${this.name}: PowerFlow update (${reason}) skipped, credit budget of ${this.config.creditBudget || 1850} used up`);
				return;
			}
		}

		// Old data: show that it is being updated instead of presenting it as current
		if (hasCache && age > (this.config.staleAfter || 30*60*1000))
			this.sendSocketNotification("POWERFLOW_UPDATING");

		console.log(`node_helper ${this.name}: PowerFlow update (${reason}), data is ${hasCache ? Math.round(age/60000) + " min old" : "not available"}, credits used: ${this.solarEdgeApi.creditUsage.used}`);
		this.powerFlowFetching = true;
		this.lastPowerFlowAttempt = now;
		this.fetchPowerFlowAsync().finally(() => { this.powerFlowFetching = false; });
	},

	fetchPowerFlowAsync: async function() {
	
		if (!this.config){
			console.error(`node_helper ${this.name}:Configuration has not been set!`);
			return;
		}

		try {
			const powerFlow = await this.solarEdgeApi.fetchCurrentPowerFlow();

			var d = new Date();
			this.productionSpan.day = d.getDay();
			this.productionSpan.firstProduction =
			this.productionSpan.lastProduction = "-";

			if (this.updatesToday.date !== d.toDateString())
				this.updatesToday = { date: d.toDateString(), count: 0 };
			this.updatesToday.count++;

			const powerflowReply = {
				powerflow: powerFlow,
				productionSpan: this.productionSpan,
				requestCount: this.updatesToday.count,
				timestamp: Date.now() // time of the measurement, the module shows this as "Stand"
			};

			this.succeeded("powerflow", powerflowReply);
			this.sendSocketNotification("POWERFLOW", powerflowReply);
		} catch (err) {
			this.reportError("powerflow", err);
			// e.g. network not yet up after boot: retry after 1, 2, 5 and 10 minutes, but only if someone is around
			if (Date.now() - this.lastPresence < 30*60*1000)
				this.retryLater("powerflow", () => this.requestPowerFlowUpdate("retry"), [60*1000, 2*60*1000, 5*60*1000, 10*60*1000]);
		}
	},

	fetchProductionAsync: async function() {
		if (!this.config){
			console.error(`node_helper ${this.name}:Configuration has not been set!`);
			return;
		}

		try {
			const production = await this.solarEdgeApi.fetchProduction();
			this.succeeded("production", production);
			this.sendSocketNotification("PRODUCTION", production);
		} catch (err) {
			this.reportError("production", err);
			this.retryLater("production", () => this.fetchProductionAsync());
		}
	},

	fetchSiteDetailsAsync: async function() {
		if (!this.config){
			console.error(`node_helper ${this.name}:Configuration has not been set!`);
			return;
		}

		try {
			const siteDetails = await this.solarEdgeApi.fetchSiteDetails();
			this.succeeded("siteDetails", siteDetails);
			this.sendSocketNotification("SITEDETAILS", siteDetails);
		} catch (err) {
			this.reportError("siteDetails", err);
			this.retryLater("siteDetails", () => this.fetchSiteDetailsAsync());
		}
	},

	fetchAutarchyAsync: async function() {
		console.log(`node_helper ${this.name}: fetchAutarchyAsync()`);

		if (!this.config){
			console.error(`node_helper ${this.name}:Configuration has not been set!`);
			return;
		}

		try{
			const autarchy = await this.solarEdgeApi.fetchAutarchy();
			this.succeeded("autarchy", autarchy);
			this.sendSocketNotification("AUTARCHY", autarchy);
			console.log(`node_helper ${this.name}: sent AUTARCHY`);
		} catch (err) {
			this.reportError("autarchy", err);
			this.retryLater("autarchy", () => this.fetchAutarchyAsync());
		}
	},

	/**
	 * Fetches the current Tesla charge status.
	 * If the car is sleeping, it is woken up by the QueryTesla command, so make sure that
	 * the minimum time between calls is respected to avoid excessive wake-ups.
	 * @param {boolean} wakeUp Whether to wake up the car if it is sleeping.
	 * @return {Promise<void>}
	 */
	async fetchTeslaChargeAsync(wakeUp = false) {
		console.log(`node_helper ${this.name}: fetchTeslaChargeAsync(${wakeUp})`);

		if (!this.config){
			console.error(`node_helper ${this.name}:Configuration has not been set!`);
			return;
		}

		try{
			const isAwake = JSON.parse((await this.callQueryTesla('-isAwake')).trim().toLowerCase());

			if (wakeUp == false && !isAwake) {
				console.log(`node_helper ${this.name}: Tesla is sleeping, not fetching charge status`);
				return;
			} else {
				const teslaData = JSON.parse(await this.callQueryTesla('-getCharge'));
				this.teslaData = teslaData;

				// {
				// 	"vin": "....",
				// 	"displayName": "....",
				// 	"state": "online",
				// 	"locked": true,
				// 	"odometer": 22827.142454,
				// 	"batteryLevel": 53,
				// 	"batteryRange": 176.18,
				// 	"estimatedBatteryRange": 176.18,
				// 	"chargingState": "Stopped",
				// 	"minutesToFullCharge": 0,
				// 	"chargerActualCurrent": 0,
				// 	"chargeAmps": 16,
				// 	"chargerPower": 0,
				// 	"chargeEnergyAdded": 0,
				// 	"chargeLimitStateOfCharge": 70,
				// 	"timestamp": 1761296565625
				// }

				this.sendSocketNotification("TESLA", teslaData);
				console.log(`node_helper ${this.name}: sent TESLA`);
			}
		} catch (err) {
			console.error("Error fetching Tesla charge status:", err);
		}
	},

	/**
	 * Calls the QueryTesla command with the given parameters, waits for the process to finish,
	 * and returns the output.
	 * @param {string} parameters parameters for QueryTesla
	 * @returns Output from QueryTesla
	 * Sample output:
	 * {
			"vin": "....",
			"displayName": "....",
			"state": "online",
			"locked": true,
			"odometer": 22827.142454,
			"batteryLevel": 53,
			"batteryRange": 176.18,
			"estimatedBatteryRange": 176.18,
			"chargingState": "Stopped",
			"minutesToFullCharge": 0,
			"chargerActualCurrent": 0,
			"chargeAmps": 16,
			"chargerPower": 0,
			"chargeEnergyAdded": 0,
			"chargeLimitStateOfCharge": 70,
			"timestamp": 1761296565625
		}
	 */
	async callQueryTesla(parameters) {
		console.log(`node_helper ${this.name}: callQueryTesla(${parameters})`);

		return new Promise((resolve, reject) => {
			execFile('/home/mav/tesla/QueryTesla', [parameters], (err, stdout, stderr) => {
				if (err) {
					console.error('Error calling QueryTesla:', err);
					return reject(err);
				}
				if (stderr)
					console.error('QueryTesla stderr:', stderr);

				resolve(stdout);
			});
		});
	},

	/**
	 * Update spot prices with retries
	 * @param {Number} maxAttempts Max. number of retries
	 * @returns true if update was successful, false else
	 */
	updateSpotPricesAsync: async function(maxAttempts = 5) {
		var attempt;
		for (attempt=1; attempt <= maxAttempts; attempt++) {
			try {
				console.log(`Try #${attempt} fetching spot prices at ${new Date().toLocaleTimeString()}`);
				await this.spotPrices.updateSpotPricesAsync(0,1);
				console.log(`Successfully updated spot prices on attempt #${attempt}`);
				return true;
			} catch (error) {
				console.error(`Error updating spot prices: ${error}`);
				await new Promise(resolve => setTimeout(resolve, attempt * 10000)); // Wait longer between attempts
			}
		}
		console.error(`Giving up after ${maxAttempts} attempts to update spot prices`);
		return false;
	},

	/**
	 * Sends current spot price data to the module.
	 * Does NOT fetch new data; update is done periodically elsewhere.
	 */
	sendSpotPrices: function() {
		console.log(`node_helper ${this.name}: sendSpotPrices()`);

		try {
			this.sendSocketNotification("SPOTPRICES", {
				currentPrice: this.spotPrices.currentPrice,
				currentPriceDate: this.spotPrices.currentPriceDate,
				minTodayPrice: this.spotPrices.minTodayPrice,
				minTodayPriceDate: this.spotPrices.minTodayPriceDate,
				maxTodayPrice: this.spotPrices.maxTodayPrice,
				maxTodayPriceDate: this.spotPrices.maxTodayPriceDate,
				prices: this.spotPrices.prices,
				dates: this.spotPrices.dates,
				unit: this.spotPrices.unit,
				updateTimestamp: this.spotPrices.updateTimestamp,
			});
			console.log(`node_helper ${this.name}: sent SPOTPRICES`);
		} catch(error) {
			console.error(`Request for spotPrice returned error  ${error}`);
		}
	},

	fetchStorageDataAsync: async function() {
		console.log(`node_helper ${this.name}: fetchStorageDataAsync()`);

		if (!this.config){
			console.error(`node_helper ${this.name}:Configuration has not been set!`);
			return;
		}
		try{
			const now = new Date();
			// Create "today 00:00:00"
			const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);

			const storageData = await this.solarEdgeApi.fetchStorageData(startOfDay, now);
			this.sendSocketNotification("STORAGEDATA", storageData);
			console.log(`node_helper ${this.name}: sent STORAGEDATA`);
		} catch (err) {
			console.error(`Error fetching storage data: ${err}`);
			this.retryLater("storage", () => this.fetchStorageDataAsync(), [60*1000, 2*60*1000, 5*60*1000, 10*60*1000]);
		}
	},
});
