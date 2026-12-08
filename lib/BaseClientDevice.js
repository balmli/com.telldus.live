'use strict';

const Homey = require('homey');

module.exports = class BaseClientDevice extends Homey.Device {

    onDeleted() {
        this._deleted = true;
        this.clearCheckData();
    }

    getId() {
        return this.getData().id;
    }

    getUuid() {
        return this.getData().uuid;
    }

    getApi() {
        return this._api;
    }

    getShortName() {
        return undefined;
    }

    async onSettings({oldSettings, newSettings, changedKeys}) {
        if (changedKeys.includes('Polling_Interval')) {
            this.scheduleCheckData(newSettings.Polling_Interval);
        }
    }

    async checkData() {
        if (this._deleted) {
            return;
        }
        try {
            this.clearCheckData();
            await this.fetchClientState();
            await this.fetchSensorValues();
            await this.fetchDevicesValues();
        } catch (err) {
            this.log('checkData error', err);
            if (err && err.status === 429) {
                // Rate limited: wait at least twice the normal interval before the next poll
                this._rateLimited = true;
            }
        } finally {
            this.scheduleCheckData();
        }
    }

    clearCheckData() {
        if (this.curTimeout) {
            this.homey.clearTimeout(this.curTimeout);
            this.curTimeout = undefined;
        }
    }

    async scheduleCheckData(seconds) {
        if (this._deleted) {
            return;
        }
        this.clearCheckData();
        let interval = seconds;
        if (!interval) {
            let settings = await this.getSettings();
            interval = settings.Polling_Interval || 30;
            if (this._rateLimited) {
                this._rateLimited = false;
                interval *= 2;
            }
            // Spread out polling so several connections do not hit the API at the same moment
            interval += Math.random() * Math.min(interval * 0.1, 10);
        }
        this.curTimeout = this.homey.setTimeout(this.checkData.bind(this), interval * 1000);
    }

};