/* ============================================================
   Экспресс-оценка роботизации операций авиакомпании — демонстрационный стенд
   Vanilla JS, без сборки и внешних зависимостей.
   ============================================================ */

(function () {
  'use strict';

  var API = {
    recommendations: '/api/recommendations',
    scenarios: '/api/calculation/scenarios',
    exportPdf: '/api/calculation/export/pdf',
    exportExcel: '/api/calculation/export/excel'
  };

  var MAX_SELECTED = 3;
  var NBSP = ' ';

  /* ---------- Пресеты сценариев ---------- */
  /* Объекты выбраны по производственному циклу авиакомпании:
     обработка багажа и сборка ULD → перронное обслуживание →
     бортовое питание → склад запасных частей и бортового имущества.
     Базовые типы объектов платформы: терминал (обработка грузов) и
     склад (хранение и комплектация). */

  var PRESETS = [
    {
      id: 'uld-baggage',
      title: 'Обработка багажа и сборка ULD',
      objectType: 'terminal',
      query: 'сборка контейнеров ULD с багажом и перевозка на посадку',
      params: {
        area: 12000, operations: 520000, staff: 140, salary: 88000, shifts: 3,
        workingDays: 365, electricity: 18, avgWeight: 22, capex_budget: 80,
        payroll_factor: 1.302, payback_horizon: 7
      }
    },
    {
      id: 'ramp-service',
      title: 'Перронное обслуживание: доставка к борту',
      objectType: 'terminal',
      query: 'доставка багажа и контейнеров к борту самолёта',
      params: {
        area: 20000, operations: 380000, staff: 95, salary: 88000, shifts: 2,
        workingDays: 365, electricity: 18, avgWeight: 1200, capex_budget: 80,
        payroll_factor: 1.302, payback_horizon: 7
      }
    },
    {
      id: 'catering',
      title: 'Бортовое питание: производство и комплектация',
      objectType: 'warehouse',
      query: 'комплектация бортпитания и уборка посуды на производстве',
      params: {
        area: 6000, operations: 120000, staff: 180, salary: 75000, shifts: 2,
        workingDays: 365, electricity: 20, avgWeight: 25, capex_budget: 60,
        payroll_factor: 1.302, payback_horizon: 7
      }
    },
    {
      id: 'spare-parts',
      title: 'Склад запасных частей и бортового имущества',
      objectType: 'warehouse',
      query: 'хранение и выдача запасных частей и бортового имущества',
      params: {
        area: 12000, operations: 60000, staff: 70, salary: 95000, shifts: 1,
        workingDays: 365, electricity: 10, avgWeight: 45, capex_budget: 40,
        payroll_factor: 1.302, payback_horizon: 7
      }
    }
  ];

  var QUERY_EXAMPLES = [
    'перевозка багажа',
    'погрузка контейнеров ULD в самолёт',
    'комплектация бортпитания',
    'уборка салона самолёта',
    'хранение запасных частей'
  ];

  var OBJECT_LABELS = {
    terminal: 'Терминал и обработка грузов',
    warehouse: 'Склад и производство'
  };

  /* ---------- Состояние ---------- */

  var state = {
    preset: PRESETS[0],
    query: PRESETS[0].query,
    recommendations: [],
    selected: [],
    scenarios: null,
    lastAction: null
  };

  var dom = {};

  /* ---------- Форматирование чисел по-русски ---------- */

  function isNum(v) {
    return typeof v === 'number' && isFinite(v);
  }

  function groupThousands(intPart) {
    return intPart.replace(/\B(?=(\d{3})+(?!\d))/g, NBSP);
  }

  function fmtNum(value, decimals) {
    if (!isNum(value)) return '—';
    var d = typeof decimals === 'number' ? decimals : 0;
    var fixed = Math.abs(value).toFixed(d);
    var parts = fixed.split('.');
    var sign = value < 0 ? '−' : '';
    return sign + groupThousands(parts[0]) + (parts[1] ? ',' + parts[1] : '');
  }

  function fmtMoney(value) {
    if (!isNum(value)) return '—';
    var abs = Math.abs(value);
    var sign = value < 0 ? '−' : '';
    if (abs >= 1e6) {
      return sign + fmtNum(abs / 1e6, 1) + NBSP + 'млн' + NBSP + '₽';
    }
    if (abs >= 1e3) {
      return sign + fmtNum(abs / 1e3, 0) + NBSP + 'тыс.' + NBSP + '₽';
    }
    return sign + fmtNum(abs, 0) + NBSP + '₽';
  }

  function fmtPct(value, decimals) {
    if (!isNum(value)) return '—';
    return fmtNum(value, typeof decimals === 'number' ? decimals : 1) + NBSP + '%';
  }

  function pluralYears(value) {
    var n = Math.round(value * 10) / 10;
    var isInt = Math.abs(n - Math.round(n)) < 1e-9;
    var i = Math.floor(n);
    var m10 = i % 10;
    var m100 = i % 100;
    if (!isInt) {
      return (m10 >= 1 && m10 <= 4) ? 'года' : 'лет';
    }
    if (m10 === 1 && m100 !== 11) return 'год';
    if (m10 >= 2 && m10 <= 4 && (m100 < 10 || m100 >= 20)) return 'года';
    return 'лет';
  }

  function fmtYears(value) {
    if (!isNum(value) || value <= 0) return '—';
    return fmtNum(value, 1) + NBSP + pluralYears(value);
  }

  function fmtMonth(value) {
    if (!isNum(value) || value <= 0) return '—';
    return fmtNum(value, 0) + NBSP + 'мес.';
  }

  /* ---------- Утилиты DOM ---------- */

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  /* ---------- Работа с API ---------- */

  function request(url, body) {
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (text) {
          throw new Error('HTTP ' + res.status + (text ? ': ' + text.slice(0, 200) : ''));
        }, function () {
          throw new Error('HTTP ' + res.status);
        });
      }
      return res.json();
    });
  }

  function showServiceError(container, message, onRetry) {
    clear(container);
    var box = el('div', 'status__box status__box--error');
    var wrap = el('div');
    wrap.appendChild(el('div', 'status__text', 'Сервис временно недоступен'));
    wrap.appendChild(el('div', 'status__hint', message || 'Не удалось получить данные от сервера.'));
    var actions = el('div', 'status__actions');
    var retry = el('button', 'btn btn--secondary btn--small', 'Повторить');
    retry.type = 'button';
    retry.addEventListener('click', onRetry);
    actions.appendChild(retry);
    box.appendChild(wrap);
    box.appendChild(actions);
    container.appendChild(box);
  }

  function showInfo(container, message) {
    clear(container);
    var box = el('div', 'status__box status__box--info');
    box.appendChild(el('div', 'status__text', message));
    container.appendChild(box);
  }

  function showLoading(container, message) {
    clear(container);
    var box = el('div', 'status__box status__box--loading');
    box.appendChild(el('div', 'status__text', message));
    container.appendChild(box);
  }

  /* ---------- 2. Пресеты ---------- */

  function renderPresets() {
    clear(dom.presets);
    PRESETS.forEach(function (preset) {
      var btn = el('button', 'preset');
      btn.type = 'button';
      btn.setAttribute('aria-pressed', preset.id === state.preset.id ? 'true' : 'false');
      btn.appendChild(el('span', 'preset__name', preset.title));
      var meta = OBJECT_LABELS[preset.objectType] + ' · ' +
        fmtNum(preset.params.operations, 0) + NBSP + 'опер./год · ' +
        fmtNum(preset.params.staff, 0) + NBSP + 'чел. · ' +
        fmtNum(preset.params.area, 0) + NBSP + 'м²';
      btn.appendChild(el('span', 'preset__meta', meta));
      btn.addEventListener('click', function () {
        if (state.preset.id === preset.id) return;
        state.preset = preset;
        state.query = preset.query;
        dom.queryInput.value = preset.query;
        state.recommendations = [];
        state.selected = [];
        state.scenarios = null;
        renderPresets();
        renderParams();
        renderSolutions();
        renderEconomy();
        renderExport();
        loadRecommendations();
      });
      dom.presets.appendChild(btn);
    });
  }

  function renderParams() {
    clear(dom.params);
    var p = state.preset.params;
    var rows = [
      ['Тип объекта', OBJECT_LABELS[state.preset.objectType] || state.preset.objectType],
      ['Площадь', fmtNum(p.area, 0) + NBSP + 'м²'],
      ['Операций в год', fmtNum(p.operations, 0)],
      ['Персонал', fmtNum(p.staff, 0) + NBSP + 'чел.'],
      ['Средняя зарплата', fmtMoney(p.salary)],
      ['Смен в сутки', fmtNum(p.shifts, 0)],
      ['Электроэнергия', fmtNum(p.electricity, 1) + NBSP + '₽/кВт·ч'],
      ['Средний вес груза', fmtNum(p.avgWeight, 0) + NBSP + 'кг'],
      ['Бюджет CAPEX', fmtNum(p.capex_budget, 0) + NBSP + 'млн' + NBSP + '₽'],
      ['Горизонт окупаемости', fmtNum(p.payback_horizon, 0) + NBSP + 'лет']
    ];
    rows.forEach(function (row) {
      var cell = el('div', 'params__cell');
      cell.appendChild(el('dt', 'params__key', row[0]));
      cell.appendChild(el('dd', 'params__val', row[1]));
      dom.params.appendChild(cell);
    });
  }

  /* ---------- 3. Подбор решений ---------- */

  function renderQueryExamples() {
    clear(dom.chips);
    QUERY_EXAMPLES.forEach(function (q) {
      var chip = el('button', 'chip', q);
      chip.type = 'button';
      chip.addEventListener('click', function () {
        dom.queryInput.value = q;
        state.query = q;
        loadRecommendations();
      });
      dom.chips.appendChild(chip);
    });
  }

  function metricValue(metrics, key) {
    return metrics && metrics[key] !== undefined && metrics[key] !== null ? metrics[key] : null;
  }

  function renderSolutions() {
    clear(dom.cards);
    if (!state.recommendations.length) {
      showInfo(dom.solutionsStatus, 'Выполните подбор решений — результаты появятся здесь.');
      return;
    }
    showInfo(dom.solutionsStatus, 'Найдено решений: ' + fmtNum(state.recommendations.length, 0) +
      '. Выберите до ' + MAX_SELECTED + ' решений для расчёта.');

    state.recommendations.forEach(function (rec) {
      dom.cards.appendChild(buildCard(rec));
    });
  }

  function buildCard(rec) {
    var metrics = rec.metrics || {};
    var isSelected = state.selected.some(function (s) { return s.id === rec.id; });
    var card = el('article', 'card' + (isSelected ? ' card--selected' : ''));

    var head = el('div', 'card__head');
    var titles = el('div');
    titles.appendChild(el('h3', 'card__name', rec.name));
    titles.appendChild(el('div', 'card__vendor', rec.vendor || '—'));
    head.appendChild(titles);

    var score = el('div', 'card__score');
    score.appendChild(el('span', 'card__score-val', fmtPct(rec.aiScore, 1)));
    score.appendChild(el('span', 'card__score-cap', 'AI-оценка'));
    head.appendChild(score);
    card.appendChild(head);

    if (rec.explanation) {
      card.appendChild(el('p', 'card__why', rec.explanation));
    }

    var badges = el('div', 'badge-row');
    if (rec.category) badges.appendChild(el('span', 'badge', rec.category));
    if (rec.subtype) badges.appendChild(el('span', 'badge', rec.subtype));
    if (rec.verified) badges.appendChild(el('span', 'badge badge--verified', 'Подтверждено'));
    if (rec.rating) badges.appendChild(el('span', 'badge', 'Рейтинг ' + fmtNum(rec.rating, 1)));
    if (badges.childNodes.length) card.appendChild(badges);

    var dl = el('dl', 'card__metrics');
    var lift = metricValue(metrics, 'productivityLift');
    var reduction = metricValue(metrics, 'laborReduction');
    var accuracy = metricValue(metrics, 'accuracy');
    var implementation = metricValue(metrics, 'implementation');
    var throughput = metricValue(metrics, 'throughput');

    var items = [
      ['Производительность', lift !== null ? '+' + fmtPct(lift * 100, 1) : '—'],
      ['Точность', accuracy !== null ? fmtPct(accuracy, 1) : '—'],
      ['Экономия труда', reduction !== null ? fmtPct(reduction * 100, 1) : '—'],
      ['Срок внедрения', fmtMonth(implementation)],
      ['Цена', fmtMoney(rec.price)],
      ['Пропускная способность', throughput !== null ? fmtNum(throughput, 0) : '—']
    ];
    items.forEach(function (item) {
      var wrap = el('div', 'card__metric');
      wrap.appendChild(el('dt', null, item[0]));
      wrap.appendChild(el('dd', null, item[1]));
      dl.appendChild(wrap);
    });
    card.appendChild(dl);

    // Предварительный расчёт сервиса (economicPreview) — показываем, чтобы
    // было видно экономику решения ещё до выбора.
    var preview = rec.economicPreview;
    if (preview && isNum(preview.annualSavings)) {
      var prev = el('div', 'card__preview');
      var prevLabel = el('span', 'card__preview-label', 'Предрасчёт:');
      prev.appendChild(prevLabel);
      var savingsText = preview.annualSavings > 0
        ? 'экономия ФОТ ' + fmtMoney(preview.annualSavings) + '/год'
        : 'экономии ФОТ нет';
      var prevItem = el('span', 'card__preview-item', savingsText);
      if (preview.annualSavings > 0) prevItem.classList.add('card__preview-item--good');
      prev.appendChild(prevItem);
      prev.appendChild(el('span', 'card__preview-item',
        'окупаемость ' + (isNum(preview.payback) && preview.payback > 0 ? fmtYears(preview.payback) : 'не рассчитана')));
      prev.appendChild(el('span', 'card__preview-item',
        fmtNum(preview.robotCount, 0) + NBSP + 'ед.'));
      card.appendChild(prev);
    }

    var foot = el('div', 'card__foot');
    var btn = el('button', 'btn ' + (isSelected ? 'btn--secondary' : 'btn--primary'), isSelected ? 'Убрать из расчёта' : 'В расчёт');
    btn.type = 'button';
    var limitReached = !isSelected && state.selected.length >= MAX_SELECTED;
    btn.disabled = limitReached;
    if (limitReached) btn.textContent = 'В расчёт (максимум ' + MAX_SELECTED + ')';
    btn.addEventListener('click', function () {
      toggleSelected(rec);
    });
    foot.appendChild(btn);
    card.appendChild(foot);

    return card;
  }

  function toggleSelected(rec) {
    var idx = -1;
    state.selected.forEach(function (s, i) { if (s.id === rec.id) idx = i; });
    if (idx >= 0) {
      state.selected.splice(idx, 1);
    } else {
      if (state.selected.length >= MAX_SELECTED) return;
      state.selected.push(rec);
    }
    renderSolutions();
    renderEconomy();
    renderExport();
    if (state.selected.length) loadScenarios();
    else {
      state.scenarios = null;
      renderEconomy();
    }
  }

  function loadRecommendations() {
    state.query = dom.queryInput.value.trim();
    showLoading(dom.solutionsStatus, 'Подбираем решения…');
    clear(dom.cards);

    var body = {
      objectTypeId: state.preset.objectType,
      params: state.preset.params,
      query: state.query,
      limit: 8
    };

    return request(API.recommendations, body).then(function (data) {
      state.recommendations = (data && data.recommendations) ? data.recommendations : [];
      state.selected = [];
      state.scenarios = null;
      renderSolutions();
      renderEconomy();
      renderExport();
      if (!state.recommendations.length) {
        showInfo(dom.solutionsStatus, 'По этому запросу решений не найдено. Уточните формулировку и повторите подбор.');
      }
    }).catch(function (err) {
      state.recommendations = [];
      clear(dom.cards);
      showServiceError(dom.solutionsStatus, err.message, loadRecommendations);
    });
  }

  /* ---------- 4. Экономика ---------- */

  function loadScenarios() {
    if (!state.selected.length) return Promise.resolve();
    showLoading(dom.economyStatus, 'Считаем сценарии…');
    clear(dom.tableWrap);
    clear(dom.effect);

    var body = {
      params: state.preset.params,
      solutions: state.selected
    };

    return request(API.scenarios, body).then(function (data) {
      state.scenarios = data;
      renderEconomy();
    }).catch(function (err) {
      state.scenarios = null;
      showServiceError(dom.economyStatus, err.message, loadScenarios);
    });
  }

  function renderEconomy() {
    clear(dom.economyStatus);
    clear(dom.tableWrap);
    clear(dom.effect);

    if (!state.selected.length) {
      showInfo(dom.economyStatus, 'Выберите решения кнопкой «В расчёт» — здесь появятся сценарии покупки, RaaS и кредита.');
      return;
    }
    if (!state.scenarios) {
      showLoading(dom.economyStatus, 'Считаем сценарии…');
      return;
    }

    var data = state.scenarios;
    var scenarios = data.scenarios || [];
    var base = data.baseScenario || {};

    var table = el('table', 'table');
    var thead = el('thead');
    var hrow = el('tr');
    ['Решение', 'Сценарий', 'CAPEX', 'Годовой OPEX', 'Годовой эффект', 'ROI', 'Окупаемость', 'Роботов']
      .forEach(function (title) { hrow.appendChild(el('th', null, title)); });
    thead.appendChild(hrow);
    table.appendChild(thead);

    var tbody = el('tbody');

    var baseRow = el('tr');
    baseRow.appendChild(el('td', 'table__scenario', 'Объект'));
    baseRow.appendChild(el('td', 'table__rowname', 'Без роботизации'));
    baseRow.appendChild(el('td', null, fmtMoney(base.totalCapex)));
    baseRow.appendChild(el('td', null, fmtMoney(base.totalAnnualOpex)));
    baseRow.appendChild(el('td', null, fmtMoney(0)));
    baseRow.appendChild(el('td', null, fmtPct(0, 1)));
    baseRow.appendChild(el('td', null, '—'));
    baseRow.appendChild(el('td', null, fmtNum(base.robotCount, 0)));
    tbody.appendChild(baseRow);

    scenarios.forEach(function (sc) {
      [
        ['Покупка', sc.purchase],
        ['RaaS', sc.raas],
        ['Кредит', sc.loan]
      ].forEach(function (pair, idx) {
        var model = pair[1] || {};
        var row = el('tr');
        if (idx === 0) {
          row.appendChild(el('td', 'table__scenario', sc.name || '—'));
        } else {
          row.appendChild(el('td', 'table__rowname', ''));
        }
        row.appendChild(el('td', null, pair[0]));
        row.appendChild(el('td', null, fmtMoney(model.totalCapex)));
        row.appendChild(el('td', null, fmtMoney(model.totalAnnualOpex)));
        var effect = el('td', isNum(model.netAnnualEffect) && model.netAnnualEffect >= 0 ? 'pos' : 'neg',
          fmtMoney(model.netAnnualEffect));
        row.appendChild(effect);
        var roi = el('td', isNum(model.roi) && model.roi >= 0 ? 'pos' : 'neg', fmtPct(model.roi, 1));
        row.appendChild(roi);
        row.appendChild(el('td', null, fmtYears(model.payback)));
        row.appendChild(el('td', null, fmtNum(model.robotCount, 0)));
        tbody.appendChild(row);
      });
    });

    table.appendChild(tbody);
    dom.tableWrap.appendChild(table);

    renderEffect(data);
  }

  function renderEffect(data) {
    var scenarios = data.scenarios || [];
    var base = data.baseScenario || {};

    // Все значения берутся из ответа /api/calculation/scenarios:
    // laborSavings, totalCapex, netCashAnnual, effectiveLaborReduction —
    // поля сценария «Покупка». Формулы совпадают с методикой сервиса:
    // payback = CAPEX ÷ netCashAnnual, доля ручного труда = laborSavings ÷ ФОТ.
    var totalLaborSavings = 0;
    var totalCapex = 0;
    var totalNetCash = 0;
    scenarios.forEach(function (sc) {
      var p = sc.purchase || {};
      if (isNum(p.laborSavings)) totalLaborSavings += p.laborSavings;
      if (isNum(p.totalCapex)) totalCapex += p.totalCapex;
      if (isNum(p.netCashAnnual)) totalNetCash += p.netCashAnnual;
    });

    var laborCost = isNum(base.laborCostAnnual) ? base.laborCostAnnual : 0;
    // Для одного решения берём готовый payback из ответа API;
    // для нескольких — совокупный CAPEX ÷ совокупный денежный поток (та же формула сервиса).
    var payback = null;
    if (scenarios.length === 1) {
      var single = (scenarios[0].purchase || {}).payback;
      if (isNum(single) && single > 0) payback = single;
    } else if (totalNetCash > 0) {
      payback = totalCapex / totalNetCash;
    }
    // Доля ручного труда: экономия ФОТ ÷ годовой ФОТ объекта.
    // Сценарии считаются сервисом независимо друг от друга, поэтому доля
    // ограничивается 100 % — больше ФОТ объекта сэкономить нельзя.
    var manualShare = null;
    var manualCapped = false;
    if (laborCost > 0) {
      var rawShare = (totalLaborSavings / laborCost) * 100;
      manualCapped = rawShare > 100;
      manualShare = manualCapped ? 100 : rawShare;
    }

    var wrap = el('div');
    wrap.appendChild(el('h3', 'effect__title', 'Эффект для авиакомпании'));

    var grid = el('div', 'effect__grid');

    var c1 = el('div', 'effect__cell' + (totalLaborSavings > 0 ? ' effect__cell--good' : ''));
    c1.appendChild(el('div', 'effect__label', 'Экономия ФОТ в год'));
    c1.appendChild(el('div', 'effect__value', fmtMoney(totalLaborSavings)));
    c1.appendChild(el('div', 'effect__hint', 'сумма laborSavings, сценарий «Покупка»'));
    grid.appendChild(c1);

    var c2 = el('div', 'effect__cell' + (payback !== null && payback > 0 ? ' effect__cell--good' : ''));
    c2.appendChild(el('div', 'effect__label', 'Срок окупаемости'));
    c2.appendChild(el('div', 'effect__value', fmtYears(payback)));
    c2.appendChild(el('div', 'effect__hint', payback !== null && payback > 0
      ? 'CAPEX ÷ годовой денежный поток, сценарий «Покупка»'
      : 'в выбранном сценарии окупаемость не рассчитана'));
    grid.appendChild(c2);

    var c3 = el('div', 'effect__cell' + (manualShare !== null && manualShare > 0 ? ' effect__cell--good' : ''));
    c3.appendChild(el('div', 'effect__label', 'Снижение ручных операций'));
    c3.appendChild(el('div', 'effect__value', manualShare !== null ? fmtPct(manualShare, 1) : '—'));
    c3.appendChild(el('div', 'effect__hint', manualCapped
      ? 'не более 100 % — экономия ФОТ ограничена годовым ФОТ объекта'
      : 'доля годового ФОТ объекта'));
    grid.appendChild(c3);

    wrap.appendChild(grid);

    if (scenarios.length > 1) {
      wrap.appendChild(el('p', 'effect__note',
        'Совокупные показатели собраны из значений сценария «Покупка» по каждому решению: ' +
        'экономия ФОТ — сумма laborSavings, срок окупаемости — совокупный CAPEX ÷ совокупный годовой денежный поток, ' +
        'снижение ручных операций — экономия ФОТ ÷ годовой ФОТ объекта (' + fmtMoney(laborCost) + '). ' +
        'Совокупный CAPEX — ' + fmtMoney(totalCapex) + '.' +
        (manualCapped ? ' Сценарии считаются независимо, поэтому совокупная экономия ограничена годовым ФОТ объекта.' : '')));
    } else {
      wrap.appendChild(el('p', 'effect__note',
        'Значения сценария «Покупка» из ответа сервиса расчётов. ' +
        'Годовой ФОТ объекта по базовому сценарию — ' + fmtMoney(laborCost) +
        ', CAPEX — ' + fmtMoney(totalCapex) + '.'));
    }

    var detail = el('table', 'table table--detail');
    var dHead = el('thead');
    var dRow = el('tr');
    ['Решение', 'Экономия ФОТ в год', 'Снижение ручных операций', 'Срок окупаемости']
      .forEach(function (title) { dRow.appendChild(el('th', null, title)); });
    dHead.appendChild(dRow);
    detail.appendChild(dHead);

    var dBody = el('tbody');
    scenarios.forEach(function (sc) {
      var p = sc.purchase || {};
      var row = el('tr');
      row.appendChild(el('td', 'table__scenario', sc.name || '—'));
      row.appendChild(el('td', 'pos', fmtMoney(p.laborSavings)));
      row.appendChild(el('td', null, isNum(p.effectiveLaborReduction) ? fmtPct(p.effectiveLaborReduction * 100, 1) : '—'));
      row.appendChild(el('td', null, fmtYears(p.payback)));
      dBody.appendChild(row);
    });
    detail.appendChild(dBody);
    var detailWrap = el('div', 'table-wrap');
    detailWrap.appendChild(detail);
    wrap.appendChild(detailWrap);

    dom.effect.appendChild(wrap);
  }

  /* ---------- 5. Экспорт ---------- */

  function renderExport() {
    clear(dom.exportActions);
    clear(dom.exportNote);

    if (!state.selected.length) {
      dom.exportNote.textContent = 'Выберите хотя бы одно решение — отчёт формируется по первому выбранному.';
      return;
    }

    var solution = state.selected[0];

    var pdf = el('button', 'btn btn--primary', 'Скачать PDF');
    pdf.type = 'button';
    pdf.addEventListener('click', function () {
      downloadExport(API.exportPdf, 'raschet-avtomatizacii.pdf', pdf);
    });

    var xlsx = el('button', 'btn btn--sky', 'Скачать Excel');
    xlsx.type = 'button';
    xlsx.addEventListener('click', function () {
      downloadExport(API.exportExcel, 'raschet-avtomatizacii.xlsx', xlsx);
    });

    dom.exportActions.appendChild(pdf);
    dom.exportActions.appendChild(xlsx);
    dom.exportNote.textContent = 'Отчёт по решению «' + (solution.name || '—') + '» (' + (solution.vendor || '—') + ').';
  }

  function downloadExport(url, fileName, button) {
    var original = button.textContent;
    button.disabled = true;
    button.textContent = 'Готовим файл…';

    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ params: state.preset.params, solution: state.selected[0] })
    }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.blob();
    }).then(function (blob) {
      var href = URL.createObjectURL(blob);
      var a = document.createElement('a');
      a.href = href;
      a.download = fileName;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(function () { URL.revokeObjectURL(href); }, 2000);
    }).catch(function (err) {
      dom.exportNote.textContent = 'Не удалось сформировать файл: ' + err.message;
    }).then(function () {
      button.disabled = false;
      button.textContent = original;
    });
  }

  /* ---------- Сведения о базе данных ---------- */

  function loadDataMeta() {
    var node = document.getElementById('dataMeta');
    if (!node) return;
    fetch('/api/catalog/meta')
      .then(function (res) {
        if (!res.ok) throw new Error('HTTP ' + res.status);
        return res.json();
      })
      .then(function (meta) {
        node.textContent = 'База данных каталога обновлена ' + meta.updatedAtRu
          + ' · периодичность обновления — ' + meta.frequency
          + ' · следующее обновление — ' + meta.nextUpdateRu
          + ' · решений в каталоге: ' + meta.counts.solutions
          + ' · ' + meta.sources.length + ' источника данных';
      })
      .catch(function () {
        node.textContent = 'Сведения о базе данных временно недоступны.';
      });
  }

  /* ---------- Инициализация ---------- */

  function init() {
    dom.presets = document.getElementById('presetsGrid');
    dom.params = document.getElementById('paramsSummary');
    dom.searchForm = document.getElementById('searchForm');
    dom.queryInput = document.getElementById('queryInput');
    dom.chips = document.getElementById('queryChips');
    dom.solutionsStatus = document.getElementById('solutionsStatus');
    dom.cards = document.getElementById('solutionCards');
    dom.economyStatus = document.getElementById('economyStatus');
    dom.tableWrap = document.getElementById('scenarioTableWrap');
    dom.effect = document.getElementById('effectBlock');
    dom.exportActions = document.getElementById('exportActions');
    dom.exportNote = document.getElementById('exportNote');

    renderPresets();
    renderParams();
    renderQueryExamples();
    dom.queryInput.value = state.query;
    renderSolutions();
    renderEconomy();
    renderExport();

    dom.searchForm.addEventListener('submit', function (event) {
      event.preventDefault();
      loadRecommendations();
    });

    loadRecommendations();
    loadDataMeta();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();
