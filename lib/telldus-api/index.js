'use strict';

const assert = require('assert');
const crypto = require('crypto');
const querystring = require('querystring');
const https = require('https');
const http = require('http');
const { URLSearchParams } = require('url');

// node-fetch 3 is ESM-only; require() returns the module namespace, so use its default export
const nodeFetchModule = require('node-fetch');
const nodeFetch = nodeFetchModule.default || nodeFetchModule;
const OAuth = require('oauth-1.0a');
const constants = require('./constants');

function getFinalUrl(url, qs) {
    return qs ? `${url}?${querystring.stringify(qs)}` : url;
}

const supportedMethods = Object.values(constants.commands).reduce((memo, num) => memo + num, 0);

// https://github.com/johnlemonse/homebridge-telldus/issues/76
async function fetch(url, opts) {
    return nodeFetch(url, {
        ...opts,
        agent: ({ protocol }) => (protocol === 'http:' ? new http.Agent() : new https.Agent({ minVersion: 'TLSv1' })),
    });
}

const MAX_RATE_LIMIT_RETRIES = 2;
const MAX_RETRY_DELAY_MS = 5000;

class HttpError extends Error {
    constructor(status, retryAfterSeconds) {
        super(status === 429
            ? 'Telldus is limiting the number of requests (HTTP 429). Please wait a minute and try again.'
            : `Unexpected response from Telldus (HTTP ${status})`);
        this.name = 'HttpError';
        this.status = status;
        this.retryAfterSeconds = retryAfterSeconds;
    }
}

function getRetryDelayMs(response, attempt) {
    const retryAfter = parseInt(response.headers.get('retry-after'), 10);
    const delay = retryAfter > 0 ? retryAfter * 1000 : 1000 * (attempt + 1) * (attempt + 1);
    return Math.min(delay, MAX_RETRY_DELAY_MS);
}

// Performs the request, retrying a few times with a short delay when the server answers 429.
async function fetchWithRateLimitRetry(url, createOpts, log) {
    for (let attempt = 0; ; attempt++) {
        const response = await fetch(url, createOpts());
        if (response.status !== 429 || attempt >= MAX_RATE_LIMIT_RETRIES) {
            if (response.status !== 200) {
                const retryAfter = parseInt(response.headers.get('retry-after'), 10);
                throw new HttpError(response.status, retryAfter > 0 ? retryAfter : undefined);
            }
            return response;
        }
        const delay = getRetryDelayMs(response, attempt);
        if (log) log(`Got HTTP 429, retrying in ${delay} ms`);
        await new Promise(resolve => setTimeout(resolve, delay));
    }
}

class Api {
    constructor({ log }) {
        this.log = log;
    }

    async getProfile() {
        return this.request({ path: '/user/profile' });
    }

    async listSensors({ telldusClientId, online, ignored }) {
        const response = await this.request({
            path: '/sensors/list',
            qs: {
                includeIgnored: ignored === true ? 1 : 0,
                includeValues: 1,
                includeScale: 1,
                includeUnit: 1
            }
        });
        return response.sensor
            .filter(s => !telldusClientId || telldusClientId === s.client)
            .filter(s => online === undefined || online === true && (!s.online || s.online === '1') || online === false && (!s.online || s.online !== '1'))
            .filter(s => ignored === undefined || ignored === true && s.ignored === 1 || ignored === false && s.ignored !== 1)
            ;
    }

    async getSensorInfo(id) {
        return this.request({ path: '/sensor/info', qs: { id } });
    }

    async setSensorName(id, name) {
        return this.request({ path: '/sensor/setName', qs: { id, name } });
    }

    async setSensorIgnore(id, ignore) {
        return this.request({ path: '/sensor/setIgnore', qs: { id, ignore } });
    }

    async listClients() {
        return this.request({ path: '/clients/list' });
    }

    async listDevices({ telldusClientId, deviceTypes, methods }) {
        const response = await this.request({
            path: '/devices/list',
            qs: { supportedMethods, extras: 'devicetype,parameters,transport' }
        });
        const deviceTypeIds = deviceTypes && deviceTypes.length > 0 ? deviceTypes.map(d => d.id) : undefined;
        return response.device
            .filter(d => !telldusClientId || telldusClientId === d.client)
            .filter(d => !d.deviceType || !deviceTypeIds || deviceTypeIds.includes(d.deviceType.toUpperCase()))
            .filter(d => !d.methods || !methods || methods.length === 0 ||
                methods.map(m => (m & d.methods) > 0 ? 1 : 0).reduce((a, b) => a + b, 0) > 0)
            .map(d => {
                return {
                    ...d,
                    deviceTypeDescr: d.deviceType ? constants.DEVICE_TYPES_INVERTED[d.deviceType.toUpperCase()] : undefined
                }
            });
    }

    async getDeviceInfo(id) {
        const d = await this.request({ path: '/device/info', qs: { id, supportedMethods } });
        return {
            ...d,
            deviceTypeDescr: d.deviceType ? constants.DEVICE_TYPES_INVERTED[d.deviceType.toUpperCase()] : undefined
        };
    }

    async addDevice(device) {
        return this.request({ path: '/device/setName', qs: device });
    }

    async deviceLearn(id) {
        return this.request({ path: '/device/learn', qs: { id } });
    }

    async setDeviceModel(id, model) {
        return this.request({ path: '/device/setModel', qs: { id, model } });
    }

    async setDeviceName(id, name) {
        return this.request({ path: '/device/setName', qs: { id, name } });
    }

    async setDeviceParameter(id, parameter, value) {
        return this.request({ path: '/device/setParameter', qs: { id, parameter, value } });
    }

    async setDeviceProtocol(id, protocol) {
        return this.request({ path: '/device/setProtocol', qs: { id, protocol } });
    }

    async removeDevice(id) {
        return this.request({ path: '/device/remove', qs: { id } });
    }

    async bellDevice(id) {
        return this.request({ path: '/device/bell', qs: { id } });
    }

    async dimDevice(id, level) {
        return this.request({ path: '/device/dim', qs: { id, level } });
    }

    async onOffDevice(id, on) {
        return this.request({ path: `/device/turn${on ? 'On' : 'Off'}`, qs: { id } });
    }

    async stopDevice(id) {
        return this.request({ path: '/device/stop', qs: { id } });
    }

    async upDownDevice(id, up) {
        return this.request({ path: `/device/${up ? 'up' : 'down'}`, qs: { id } });
    }

    async commandDevice(id, command, value) {
        if (!constants.commands[command]) throw new Error('Invalid command supplied');
        return this.request({ path: '/device/command', qs: { id, method: command, value } });
    }

    async listEvents() {
        return this.request({ path: '/events/list' });
    }

    async systemInfo() {
        return this.request({ path: '/system/info' });
    }

    /**
     * Returns device history
     * @param id device id
     * @param from timestamp in seconds
     * @param to timestamp in seconds
     * @returns {*} a Promise
     */
    async deviceHistory(id, from, to) {
        return this.request({ path: '/device/history', qs: { id, from, to } });
    }
}

class LocalApi extends Api {
    constructor({ host, accessToken, tokenRefreshIntervalSeconds = 60 * 60, log }) {
        super({ log });

        this.host = host;
        this.accessToken = accessToken;
        this.tokenRefreshIntervalSeconds = tokenRefreshIntervalSeconds;

        this.lastRefresh = 0;
    }

    getBaseUrl() {
        return `http://${this.host}/api`;
    }

    async getRequestToken(appName) {
        const response = await fetch(`${this.getBaseUrl()}/token`, {
            method: 'PUT',
            body: new URLSearchParams({ app: appName }),
        });
        assert(response.status, 200);
        const body = await response.json();
        this.log('getRequestToken', appName, response.status, body);
        return body;
    }

    async exchangeRequestToken(requestToken) {
        const response = await fetch(`${this.getBaseUrl()}/token?token=${requestToken}`);
        assert(response.status, 200);
        const body = await response.json();
        this.log('exchangeRequestToken', requestToken, response.status, body);
        if (body.error) return undefined;
        return body.token;
    }

    async refreshAccessToken() {
        if (new Date().getTime() - this.lastRefresh < this.tokenRefreshIntervalSeconds * 1000) return;
        this.lastRefresh = new Date().getTime();

        const response = await fetch(`${this.getBaseUrl()}/refreshToken?token=${this.accessToken}`, {
            headers: {
                Authorization: `Bearer ${this.accessToken}`,
            },
        });

        assert(response.status, 200);

        const body = await response.json();

        if (!body.expires) {
            this.log(body);
            throw new Error(`Unable to refresh access token: ${body.error}`);
        }

        this.log('Refreshed access token, expires', new Date(body.expires * 1000).toISOString());
    }

    async request({ method = 'GET', path, qs }) {
        await this.refreshAccessToken();

        const finalUrl = getFinalUrl(`${this.getBaseUrl()}${path}`, qs);

        const response = await fetchWithRateLimitRetry(finalUrl, () => ({
            method,
            headers: {
                Authorization: `Bearer ${this.accessToken}`,
            },
        }), this.log);
        return response.json();
    }
}

class LiveApi extends Api {
    constructor(config, { log }) {
        super({ log });
        this.config = config;
    }

    async request({ method = 'GET', path, qs }) {
        const telldusLiveBaseUrl = 'https://pa-api.telldus.com/json';

        const {
            key,
            secret,
            tokenKey,
            tokenSecret,
        } = this.config;

        const oauth = OAuth({
            consumer: {
                key,
                secret,
            },
            signature_method: 'HMAC-SHA1',
            hash_function: (baseString, key2) => crypto.createHmac('sha1', key2).update(baseString).digest('base64'),
        });

        const finalUrl = getFinalUrl(`${telldusLiveBaseUrl}${path}`, qs);

        // A new OAuth header (nonce, timestamp) is needed for every attempt
        const response = await fetchWithRateLimitRetry(finalUrl, () => ({
            method,
            headers: {
                ...oauth.toHeader(oauth.authorize(
                    { url: finalUrl, method },
                    { key: tokenKey, secret: tokenSecret },
                )),
            },
        }), this.log);
        return response.json();
    }
}

module.exports = { LocalApi, LiveApi, HttpError };
