(function () {
  'use strict';

  var GENERIC_ERROR = "We couldn't find an order matching those details";
  var STATUS_LABELS = {
    CONFIRMED: 'Confirmed',
    SHIPPED: 'Shipped',
    OUT_FOR_DELIVERY: 'Out for Delivery',
    DELIVERED: 'Delivered'
  };

  function formatEta(value) {
    if (!value) return 'Not available yet';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return 'Not available yet';
    return 'Estimated delivery: ' + date.toLocaleDateString(undefined, {
      year: 'numeric', month: 'long', day: 'numeric'
    });
  }

  function formatTimestamp(value) {
    if (!value) return '';
    var date = new Date(value);
    if (Number.isNaN(date.getTime())) return '';
    return ' — ' + date.toLocaleString();
  }

  function buildTimeline(container, steps) {
    container.replaceChildren();
    steps.forEach(function (step) {
      var item = document.createElement('li');
      item.textContent = STATUS_LABELS[step.status] || step.status;
      if (step.completedAt) item.textContent += formatTimestamp(step.completedAt);
      if (step.state === 'current') item.setAttribute('aria-current', 'step');
      container.appendChild(item);
    });
  }

  function showError(errorElement, resultElement) {
    resultElement.hidden = true;
    errorElement.textContent = GENERIC_ERROR;
    errorElement.hidden = false;
  }

  function renderLocation(view) {
    var locationSection = document.querySelector('#tracking-location');
    var locationText = document.querySelector('#tracking-location-text');
    var mapContainer = document.querySelector('#tracking-map');

    locationSection.hidden = true;
    mapContainer.hidden = true;

    if (!view.location || !Number.isFinite(view.location.lat) || !Number.isFinite(view.location.lon)) return;

    locationText.textContent = 'Latest coordinates: ' + view.location.lat.toFixed(4) + ', ' + view.location.lon.toFixed(4);
    locationSection.hidden = false;
    mapContainer.hidden = false;

    if (typeof globalThis.L !== 'undefined') {
      try {
        var map = globalThis.L.map(mapContainer).setView([view.location.lat, view.location.lon], 13);
        globalThis.L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
          attribution: '&copy; OpenStreetMap contributors'
        }).addTo(map);
        globalThis.L.marker([view.location.lat, view.location.lon]).addTo(map);
      } catch (_error) {
        mapContainer.hidden = true;
      }
    } else {
      mapContainer.hidden = true;
    }
  }

  function renderResult(view) {
    var result = document.querySelector('#tracking-result');
    var error = document.querySelector('#form-error');
    var status = document.querySelector('#tracking-status');
    var eta = document.querySelector('#tracking-eta');
    var timeline = document.querySelector('#tracking-timeline');
    var heading = document.querySelector('#tracking-result-heading');

    error.hidden = true;
    status.textContent = 'Current status: ' + (STATUS_LABELS[view.currentStatus] || view.currentStatus);
    eta.textContent = view.estimatedDelivery ? formatEta(view.estimatedDelivery) : 'Estimated Delivery Date: Not available yet';
    buildTimeline(timeline, view.steps);
    renderLocation(view);
    result.hidden = false;
    heading.focus();

    document.dispatchEvent(new CustomEvent('tracking:result', { detail: view }));
  }

  function init() {
    var form = document.querySelector('#track-form');
    var orderInput = document.querySelector('#orderId');
    var contactInput = document.querySelector('#contact');
    var error = document.querySelector('#form-error');
    var result = document.querySelector('#tracking-result');

    var params = new URLSearchParams(window.location.search);
    var prefilledOrder = params.get('order');
    if (prefilledOrder) {
      orderInput.value = prefilledOrder.slice(0, 16);
      params.delete('order');
      var cleanUrl = window.location.pathname + (params.toString() ? '?' + params.toString() : '') + window.location.hash;
      window.history.replaceState({}, '', cleanUrl);
    }

    form.addEventListener('submit', function (event) {
      event.preventDefault();
      if (!form.checkValidity()) {
        showError(error, result);
        form.reportValidity();
        return;
      }

      var payload = { orderId: orderInput.value.trim(), contact: contactInput.value.trim() };
      fetch('/api/track', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        cache: 'no-store'
      }).then(function (response) {
        if (response.status === 404 || response.status === 429) return null;
        if (!response.ok) throw new Error('request failed');
        return response.json();
      }).then(function (view) {
        if (!view) {
          showError(error, result);
          return;
        }
        renderResult(view);
        renderLocation(view);
      }).catch(function () {
        showError(error, result);
      });
    });
  }

  var api = {
    genericError: GENERIC_ERROR,
    formatEta: formatEta,
    formatTimestamp: formatTimestamp,
    buildTimeline: buildTimeline,
    renderLocation: renderLocation
  };

  globalThis.TrackPageApi = api;
  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
    else init();
  }
})();
