'use strict';

const DEFAULT_INCREMENT = 6;
const BILLING_INCREMENTS = [1, 5, 6, 10, 15];

function billedHours(minutes, incrementMinutes = DEFAULT_INCREMENT) {
   return Number((Math.ceil(Number(minutes) / incrementMinutes) * incrementMinutes / 60).toFixed(4));
}

// Price the stored quantity (ten-thousandths) against the hourly rate (cents).
const priceQuantity = (quantity, rate) =>
   Math.round(Math.round(Number(quantity) * 10000) * Math.round(Number(rate) * 100) / 10000) / 100;

function computeTimeAmounts(minutes, rate, incrementMinutes) {
   const quantity = billedHours(minutes, incrementMinutes);
   const unitCost = Math.round(Number(rate) * 100) / 100;
   return { quantity, unitCost, totalTransaction: priceQuantity(quantity, unitCost) };
}

module.exports = { DEFAULT_INCREMENT, BILLING_INCREMENTS, billedHours, billableHours: billedHours, priceQuantity, computeTimeAmounts };
