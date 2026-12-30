'use strict';

const $ = id => document.getElementById(id);
const currencies = new Set(['USD', 'EUR', 'GBP', 'CAD', 'AUD']);

function displayDate(value) {
  const [year, month, day] = String(value || '').split('-').map(Number);
  if (!year || !month || !day) return value || '—';
  return new Intl.DateTimeFormat(undefined, { year: 'numeric', month: 'long', day: 'numeric' }).format(new Date(year, month - 1, day));
}

async function loadInvoice() {
  try {
    const stored = await chrome.storage.local.get('workdesk');
    const invoice = stored?.workdesk?.invoiceDraft;
    if (!invoice || typeof invoice !== 'object') {
      $('invoiceStatus').textContent = 'No approved invoice is available. Return to the extension and review invoice details first.';
      return;
    }

    const currency = currencies.has(invoice.currency) ? invoice.currency : 'USD';
    const hours = Number(invoice.hours);
    const rate = Number(invoice.rate);
    if (!Number.isFinite(hours) || hours < 0 || !Number.isFinite(rate) || rate < 0) {
      $('invoiceStatus').textContent = 'Invoice amounts are invalid. Return to the extension and correct the invoice details.';
      return;
    }

    const money = value => new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value);
    $('number').textContent = invoice.number || '';
    $('date').textContent = displayDate(invoice.date);
    $('dueDate').textContent = displayDate(invoice.dueDate);
    $('client').textContent = invoice.client || '';
    $('email').textContent = invoice.email || '';
    $('address').textContent = invoice.address || '';
    $('description').textContent = invoice.description || '';
    $('hours').textContent = hours.toFixed(2);
    $('rate').textContent = `${money(rate)} / hour`;
    $('amount').textContent = money(hours * rate);
    $('total').textContent = money(hours * rate);
    $('invoiceStatus').hidden = true;
    $('invoiceContent').hidden = false;
    $('printButton').hidden = false;
  } catch (error) {
    console.error('Could not load approved invoice:', error);
    $('invoiceStatus').textContent = 'Invoice data could not be loaded. Check extension storage and try again.';
  }
}

$('printButton').addEventListener('click', () => window.print());
loadInvoice();
