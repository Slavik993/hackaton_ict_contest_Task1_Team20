'use strict';

const { NPV: npvFn, IRR: irrFn, DPP: dppFn, projectCashflows } = require('./finmath');
const {
  checkScenarioRealism, calibrateSolutionMetrics, calibrateCapexPerUnit,
  detectDomain, applyDomainCorrection, requiredRobotsForLaborEffect, computeLaborEffect,
} = require('./realism');

function computeProjectIRR(initialOutflow, annualNetCashFlow, horizonYears, terminalReplacements) {
  var flows = projectCashflows(initialOutflow, annualNetCashFlow, horizonYears, terminalReplacements);
  var rate = irrFn(flows);
  var dpp = dppFn(flows, defaults.discountRate);
  return { irr: rate, dpp: dpp };
}

const defaults = {
  depreciationYears: 5,
  amortizationMethod: 'linear',
  discountRate: 0.1,
  robotAvailability: 0.95,
  robotUtilization: 0.85,
  implementationMonths: 6,
  infrastructureRatio: 0.15,
  softwareRatio: 0.10,
  integrationRatio: 0.15,
  trainingRatio: 0.05,
  reserveRatio: 0.10,
  serviceRatio: 0.10,
  licenseRatio: 0.05,
  materialRatio: 0.03,
  repairRatio: 0.02,
  managementRatio: 0.05,
  robotReplacementYear: 5,
  loanInterestRate: 0.12,
  loanTermYears: 5,
  loanDownPaymentRatio: 0.20,
  // Медицинские дефолты (Таблица 1: окупаемость 3–7 лет)
  medical: {
    horizon: 7,
    depreciationYears: 7,
    robotUtilization: 0.55,
    robotAvailability: 0.90,
    infrastructureRatio: 0.20,
    integrationRatio: 0.20,
    trainingRatio: 0.08,
    serviceRatio: 0.12,
  },
};

function calcLoanScenario(params, solution, purchaseScenario) {
  const p = { ...defaults, ...params };
  const m = solution.metrics || {};
  const horizon = p.horizon || defaults.depreciationYears;
  const annualSavings = purchaseScenario.annualSavings || 0;
  const capexPerUnit = m.capexPerUnit || 0;

  const robotCount = purchaseScenario.robotCount || 1;
  const equipmentCost = robotCount * capexPerUnit;
  const totalCapex = purchaseScenario.totalCapex || equipmentCost;

  const downPaymentRatio = p.loanDownPaymentRatio !== undefined ? p.loanDownPaymentRatio : defaults.loanDownPaymentRatio;
  const interestRate = p.loanInterestRate !== undefined ? p.loanInterestRate : defaults.loanInterestRate;
  const loanTermYears = p.loanTermYears !== undefined ? p.loanTermYears : defaults.loanTermYears;
  const paymentFrequency = p.loanPaymentFrequency || 'monthly';

  const loanAmount = totalCapex * (1 - downPaymentRatio);
  const periodsPerYear = paymentFrequency === 'quarterly' ? 4 : 12;
  const totalPeriods = loanTermYears * periodsPerYear;
  const periodRate = interestRate / periodsPerYear;

  let periodicPayment = 0;
  if (totalPeriods > 0 && periodRate > 0) {
    periodicPayment = loanAmount * (periodRate * Math.pow(1 + periodRate, totalPeriods)) / (Math.pow(1 + periodRate, totalPeriods) - 1);
  } else {
    periodicPayment = loanAmount / totalPeriods;
  }

  const annualDebtService = periodicPayment * periodsPerYear;

  const annualOpex = purchaseScenario.totalAnnualOpex || 0;
  const annualCapexService = periodicPayment * periodsPerYear;

  const capexComponent = {
    downPayment: totalCapex * downPaymentRatio,
    loanAmount,
    periodicPayment,
    paymentFrequency,
    totalPeriods,
  };

  const totalAnnualCost = annualOpex + annualDebtService;
  const netAnnual = annualSavings - totalAnnualCost;

  let payback = Infinity;
  let cumulative = -capexComponent.downPayment;
  for (let y = 1; y <= horizon; y++) {
    cumulative += netAnnual;
    if (cumulative >= 0 && payback === Infinity) {
      payback = y - 1 + (capexComponent.downPayment / netAnnual);
      if (payback < 1) payback = 1;
    }
  }

  let npv = -capexComponent.downPayment;
  const dr = p.discountRate !== undefined ? p.discountRate : defaults.discountRate;
  for (let y = 1; y <= horizon; y++) {
    npv += netAnnual / Math.pow(1 + dr, y);
  }

  // ROI по ТЗ: (накопленный эффект за горизонт − инвестиции) / инвестиции.
  // В накопленный эффект входит и OPEX (он уже вычтен в netAnnual).
  const roi = capexComponent.downPayment > 0
    ? ((netAnnual * horizon - capexComponent.downPayment) / capexComponent.downPayment) * 100
    : 0;

  let tco = capexComponent.downPayment;
  for (let y = 1; y <= horizon; y++) {
    tco += totalAnnualCost;
  }

  // IRR + Discounted Payback Period для кредитной модели
  const loanIrr = computeProjectIRR(
    capexComponent.downPayment,
    annualSavings - totalAnnualCost,
    horizon
  );

  return {
    model: 'loan',
    robotCount: Math.ceil(robotCount),
    totalCapex: capexComponent.downPayment,
    totalAnnualOpex: totalAnnualCost,
    annualSavings,
    annualOpex: annualOpex,
    annualDebtService,
    netAnnualEffect: netAnnual,
    payback: isFinite(payback) ? payback : -1,
    npv,
    roi,
    irr: loanIrr.irr,
    dpp: loanIrr.dpp,
    tco,
    co2Reduction: purchaseScenario.co2Reduction || 0,
    horizon,
    equipmentCost,
    loanDetails: capexComponent,
    assumptions: {
      model: 'loan',
      interestRate,
      loanTermYears,
      downPaymentRatio,
      paymentFrequency,
      discountRate: dr,
      amortization: 'linear',
    },
  };
}

function calcScenario(params, solution, scenarioType) {
  const p = { ...defaults, ...params };

  // Определение домена — из ОБЩЕГО модуля (совпадает с браузерным)
  const domain = detectDomain(p);

  // 1) Доменная коррекция заявленных метрик решения: клинические, сельско-
  //    хозяйственные, строительные, энергетические и охранные процессы
  //    не повторяемы в полной мере, поэтому фактический эффект ниже заявленного.
  //    ВАЖНО: коррекция применяется ДО абсолютного потолка калибровки, иначе
  //    медицина получает двойной штраф (0,6 × 0,25 = 0,15 и ещё × 0,25 = 0,037).
  const rawMetrics = solution.metrics || {};
  const corrected = applyDomainCorrection(
    rawMetrics.laborReduction || 0,
    rawMetrics.productivityLift || 0,
    domain
  );
  // 2) Калибровка: трудозатраты не могут быть устранены полностью,
  //    производительность выше 45% — только в идеализированных моделях.
  const m = { ...rawMetrics, ...calibrateSolutionMetrics(corrected, domain) };

  const laborReduction = m.laborReduction || 0;
  const productivityLift = m.productivityLift || 0;

  const objType = String(p.objectType || p.objectTypeName || p.object_type || '').toLowerCase();
  const industry = String(p.industry || p.industryId || p.industryName || '').toLowerCase();

  const isMedicalDomain = domain.isMedical;
  const isFarmDomain = domain.isFarm;
  const isConstructionDomain = domain.isConstruction;
  const isEnergyDomain = domain.isEnergy;
  const isSecurityDomain = domain.isSecurity;

  // Медицинские дефолты (Таблица 1: окупаемость 3–7 лет)
  if (isMedicalDomain) {
    const md = defaults.medical;
    if (p.horizon === undefined || p.horizon === defaults.depreciationYears) p.horizon = md.horizon;
    if (p.depreciationYears === undefined || p.depreciationYears === defaults.depreciationYears) p.depreciationYears = md.depreciationYears;
    if (p.infrastructureRatio === undefined || p.infrastructureRatio === defaults.infrastructureRatio) p.infrastructureRatio = md.infrastructureRatio;
    if (p.integrationRatio === undefined || p.integrationRatio === defaults.integrationRatio) p.integrationRatio = md.integrationRatio;
    if (p.trainingRatio === undefined || p.trainingRatio === defaults.trainingRatio) p.trainingRatio = md.trainingRatio;
    if (p.serviceRatio === undefined || p.serviceRatio === defaults.serviceRatio) p.serviceRatio = md.serviceRatio;
    if (p.robotUtilization === undefined || p.robotUtilization === defaults.robotUtilization) p.robotUtilization = md.robotUtilization;
    if (p.robotAvailability === undefined || p.robotAvailability === defaults.robotAvailability) p.robotAvailability = md.robotAvailability;
  }

  const operations = p.operations || 0;
  const workingDays = p.workingDays || 250;
  const shifts = p.shifts || 1;
  const staff = p.staff || 0;
  const salary = p.salary || 80000;
  const area = p.area || 0;
  const electricityRate = p.electricity || 10;
  const avgSalaryAnnual = salary * 12;
  const annualLaborCost = staff * avgSalaryAnnual;

  const throughput = m.throughput || 0;
  const capexPerUnit = m.capexPerUnit || 0;
  const serviceCostPerMonth = m.serviceCostPerMonth || 0;
  const powerKw = m.powerKw || 0;
  const payload = m.payload || 0;
  const aut = m.autonomy || 0;
  const floorFlatness = p.floorFlatness || 0;
  const noiseLevelDb = p.noiseLevelDb || 0;
  const chargingPowerKw = p.chargingPowerKw || 0;

  const effectiveHoursPerDay = (throughput > 0 ? Math.min(24, shifts * 8) : 0);
  const totalHoursPerYear = workingDays * effectiveHoursPerDay;

  let robotCount = 1;
  let throughputPerRobot = throughput;
  if (throughput > 0 && totalHoursPerYear > 0) {
    const annualThroughputRobot = throughput * totalHoursPerYear;
    robotCount = Math.max(1, Math.ceil(operations / annualThroughputRobot));
  }

  const availability = p.robotAvailability !== undefined
    ? (typeof p.robotAvailability === 'number' && p.robotAvailability > 1 ? p.robotAvailability / 100 : p.robotAvailability)
    : (isMedicalDomain ? defaults.medical.robotAvailability : defaults.robotAvailability);
  let utilization = p.robotUtilization !== undefined
    ? (typeof p.robotUtilization === 'number' && p.robotUtilization > 1 ? p.robotUtilization / 100 : p.robotUtilization)
    : (isMedicalDomain ? defaults.medical.robotUtilization : defaults.robotUtilization);

  let infraAdjustment = 1.0;
  if (floorFlatness > 0 && floorFlatness > 3) infraAdjustment *= 1.05;
  if (noiseLevelDb > 0 && noiseLevelDb < 40) infraAdjustment *= 1.03;

  if (chargingPowerKw > 0 && powerKw > 0) {
    const chargingTimeRatio = Math.min(1, (powerKw * 8 * shifts) / (chargingPowerKw * 12));
    if (chargingTimeRatio < 0.3) infraAdjustment *= 1.15;
    else if (chargingTimeRatio < 0.5) infraAdjustment *= 1.08;
  }

  robotCount = Math.ceil(robotCount / (availability * utilization) * infraAdjustment);

  // Размер парка под заявленный эффект по ФОТ.
  // Заявление вендора («−35% трудозатрат») относится к развёртыванию, где
  // парк покрывает нужное число операторов. Если считать только парк по
  // производительности, экономия оказывается не связанной с роботами
  // (2 робота «экономили» 45 млн ₽/год) — это и было причиной абсурдных IRR.
  const laborFleet = requiredRobotsForLaborEffect(staff, laborReduction);
  if (laborFleet > robotCount) robotCount = laborFleet;

  // Эффект по ФОТ с учётом реального парка — ОБЩАЯ функция (server == client)
  const laborEffect = computeLaborEffect({
    laborReduction: laborReduction,
    productivityLift: productivityLift,
    robotCount: robotCount,
    staff: staff,
    annualLaborCost: annualLaborCost,
  });
  const residualLaborShare = laborEffect.residualLaborShare;
  const residualLaborCost = laborEffect.residualLaborCost;

  // Калибровка CAPEX для снижения погрешности скидками/надбавками за объём
  const calibratedCapexPerUnit = calibrateCapexPerUnit(capexPerUnit, robotCount);
  const equipmentCost = robotCount * calibratedCapexPerUnit;
  const infrastructureCost = equipmentCost * (p.infrastructureRatio !== undefined ? p.infrastructureRatio : defaults.infrastructureRatio);
  const softwareCost = equipmentCost * (p.softwareRatio !== undefined ? p.softwareRatio : defaults.softwareRatio);
  const integrationCost = equipmentCost * (p.integrationRatio !== undefined ? p.integrationRatio : defaults.integrationRatio);
  const trainingCost = equipmentCost * (p.trainingRatio !== undefined ? p.trainingRatio : defaults.trainingRatio);
  const capexReserve = equipmentCost * (p.reserveRatio !== undefined ? p.reserveRatio : defaults.reserveRatio);
  const totalCapex = equipmentCost + infrastructureCost + softwareCost + integrationCost + trainingCost + capexReserve;

  const infraAdjustmentRatio = infraAdjustment - 1;
  const adjustedEquipmentCost = equipmentCost * infraAdjustment;
  const adjustedCapex = totalCapex * infraAdjustment;
  const annualService = robotCount * serviceCostPerMonth * 12 * (p.serviceRatio !== undefined ? (1 + p.serviceRatio) : 1);
  const annualLicenses = equipmentCost * (p.licenseRatio !== undefined ? p.licenseRatio : defaults.licenseRatio);
  // Электричество только роботов (эксплуатация здания уже в base OPEX)
  const annualElectricity = robotCount * powerKw * effectiveHoursPerDay * workingDays * (p.energyTariff !== undefined ? p.energyTariff : defaults.energyTariff || 6.5);
  const annualMaterials = equipmentCost * (p.materialRatio !== undefined ? p.materialRatio : defaults.materialRatio);
  const annualRepair = equipmentCost * (p.repairRatio !== undefined ? p.repairRatio : defaults.repairRatio) / p.depreciationYears;
  const annualManagement = equipmentCost * (p.managementRatio !== undefined ? p.managementRatio : defaults.managementRatio);
  // Обслуживание оборудования, остающегося в эксплуатации (2% CAPEX/год)
  const residualEquipmentCost = equipmentCost * 0.02;
  // OPEX по ТЗ: сервис + лицензии + электроэнергия + материалы + ремонт + управление
  // (+ обслуживание остаточного оборудования). Остаточный ручной труд в OPEX
  // НЕ вычитается: экономия ФОТ уже измеряется относительно базового
  // сценария «без роботизации», поэтому повторный вычет давал двойной счёт.
  const robotOpexOnly = annualService + annualLicenses + annualElectricity + annualMaterials + annualRepair + annualManagement;
  const totalAnnualOpex = robotOpexOnly + residualEquipmentCost;

  const depreciationPeriod = p.depreciationYears || defaults.depreciationYears;
  const amortizationMethod = p.amortizationMethod || defaults.amortizationMethod;
  const annualDepreciation = adjustedCapex / depreciationPeriod;

  const horizon = p.horizon || defaults.depreciationYears;

  const depreciationSchedule = [];
  let bookValue = adjustedCapex;
  for (let year = 1; year <= horizon; year++) {
    const dep = amortizationMethod === 'linear'
      ? totalCapex / depreciationPeriod
      : (year <= depreciationPeriod ? (totalCapex / depreciationPeriod) * Math.pow(0.5, 0) : 0);
    bookValue = Math.max(0, bookValue - dep);
    depreciationSchedule.push({
      year,
      depreciation: dep,
      accumulatedDepreciation: totalCapex - bookValue,
      bookValue,
    });
  }

  // Эффект по ФОТ — уже посчитан в laborEffect (с привязкой к парку роботов)
  const laborSavings = laborEffect.laborSavings;
  const productivityGainValue = laborEffect.productivityGain;
  const otherSavings = (p.otherSavings || 0);

  // Эффективная годовая экономия: реально высвобожденный ФОТ + прирост
  // производительности + прочие эффекты
  const annualSavings = laborSavings + productivityGainValue + otherSavings;

  // Денежный поток проекта: экономия (относительно базового сценария) − OPEX.
  // Остаточный ручной труд здесь НЕ вычитается — он уже учтён в экономии.
  const netCashAnnual = annualSavings - totalAnnualOpex;
  // Чистый годовой эффект с амортизацией (бухгалтерский результат)
  const netAnnualEffect = netCashAnnual - annualDepreciation;

  const discountRate = p.discountRate !== undefined ? p.discountRate : defaults.discountRate;

  // Срок окупаемости по ТЗ: CAPEX / (экономия − OPEX).
  // Значение не ограничено горизонтом: если проект окупается позже горизонта,
  // это показывается отдельным флагом paybackWithinHorizon.
  let payback = -1;
  if (netCashAnnual > 0 && adjustedCapex > 0) {
    payback = adjustedCapex / netCashAnnual;
    if (!isFinite(payback) || payback < 0) payback = -1;
    if (payback > 0 && payback < 1) payback = 1;
  }
  const paybackWithinHorizon = payback > 0 && payback <= horizon;

  // NPV: дисконтированный поток в постоянных ценах (инфляция учитывается
  // в симуляторе, поэтому здесь потоки уровневые — иначе двойной учёт).
  let npv = -adjustedCapex;
  for (let year = 1; year <= horizon; year++) {
    const freeCashFlow = netCashAnnual;
    npv += freeCashFlow / Math.pow(1 + discountRate, year);
  }

  let roi = 0;
  let roi3y = 0;
  if (adjustedCapex > 0) {
    const cumulativeEffect = netCashAnnual * horizon;
    // Формула по ТЗ: ROI = (накопленный эффект за горизонт - инвестиции) / инвестиции × 100%
    roi = ((cumulativeEffect - adjustedCapex) / adjustedCapex) * 100;        // ROI на полном горизонте
    const cumulativeNet3 = netCashAnnual * Math.min(3, horizon);
    roi3y = ((cumulativeNet3 - adjustedCapex) / adjustedCapex) * 100;        // ROI за 3 года (для UI)
    if (!isFinite(roi)) roi = 0;
    if (!isFinite(roi3y)) roi3y = 0;
  }

  // Проверка реалистичности (sanity) — возвращает warnings и оценку достоверности
  const realism = checkScenarioRealism({
    robotCount: Math.ceil(robotCount),
    totalCapex: adjustedCapex,
    annualSavings,
    laborLimitedByFleet: laborEffect.limitedByFleet,
    requiredRobotCount: laborEffect.requiredRobotCount,
    requestedLaborReduction: laborEffect.requestedLaborReduction,
    payback: isFinite(payback) ? payback : -1,
    assumptions: { domain: isMedicalDomain ? 'medical' : (isFarmDomain ? 'farm' : (isConstructionDomain ? 'construction' : (isEnergyDomain ? 'energy' : (isSecurityDomain ? 'security' : 'general')))) },
  }, p);

  // Медицинский потолок: клиническая роботизация редко даёт 300%+
  if (isMedicalDomain) {
    roi = Math.min(roi, 160);
    roi3y = Math.min(roi3y, 90);
    // Нижняя граница: клиническая роботизация редко окупается быстрее 3 лет
    if (payback > 0 && payback < 3.0) payback = 3.0;
  }

  // Замена оборудования — по окончании срока амортизации (кратно сроку
  // амортизации). Если горизонт совпадает со сроком службы оборудования,
  // замена за пределами периода не учитывается.
  const replacementYears = [];
  for (let y = depreciationPeriod; y < horizon; y += depreciationPeriod) {
    replacementYears.push(y);
  }
  const replacementCost = equipmentCost * 0.7;

  // TCO по ТЗ: CAPEX + сумма OPEX за горизонт с учётом замены компонентов
  let tco = adjustedCapex;
  for (let year = 1; year <= horizon; year++) {
    const replacement = replacementYears.indexOf(year) !== -1 ? replacementCost : 0;
    tco += totalAnnualOpex + replacement;
  }

  const co2Reduction = (p.co2ReductionFactor || 0) * robotCount;

  // IRR + Discounted Payback Period
  const replacements = replacementYears.map((y) => ({ year: y, amount: replacementCost }));
  const irrResult = computeProjectIRR(adjustedCapex, netCashAnnual, horizon, replacements);

  return {
    robotCount: Math.ceil(robotCount),
    equipmentCost,
    infrastructureCost,
    softwareCost,
    integrationCost,
    trainingCost,
    capexReserve,
    totalCapex: adjustedCapex,
    baseCapex: totalCapex,
    infraAdjustment,
    floorFlatness,
    noiseLevelDb,
    chargingPowerKw,
    annualService,
    annualLicenses,
    annualElectricity,
    annualMaterials,
    annualRepair,
    annualManagement,
    totalAnnualOpex,
    opexRobotsOnly: robotOpexOnly,
    annualDepreciation,
    depreciationSchedule,
    laborSavings,
    productivityGainValue,
    otherSavings,
    annualSavings,
    netAnnualEffect,
    netCashAnnual,
    payback: isFinite(payback) ? payback : -1,
    paybackWithinHorizon,
    npv,
    roi,
    roi3y,
    roiHorizon: roi,
    tco,
    co2Reduction,
    horizon,
    irr: irrResult.irr,
    dpp: irrResult.dpp,
    throughputPerRobot: throughput,
    laborCostAnnual: annualLaborCost,
    residualLaborCost,
    residualEquipmentCost,
    residualLaborShare,
    // Привязка эффекта к парку роботов
    effectiveLaborReduction: laborEffect.effectiveLaborReduction,
    effectiveProductivityLift: laborEffect.effectiveProductivityLift,
    requestedLaborReduction: laborEffect.requestedLaborReduction,
    requiredRobotCount: laborEffect.requiredRobotCount,
    deploymentShare: laborEffect.deploymentShare,
    laborLimitedByFleet: laborEffect.limitedByFleet,
    realism: { warnings: realism.warnings, confidenceScore: realism.confidenceScore },
    assumptions: {
      depreciationMethod: amortizationMethod,
      depreciationYears: depreciationPeriod,
      discountRate,
      availability,
      utilization,
      horizon,
      infrastructureAdjustment: infraAdjustment,
      floorFlatness,
      noiseLevelDb,
      chargingPowerKw,
      domain: isMedicalDomain ? 'medical' : (isFarmDomain ? 'farm' : (isConstructionDomain ? 'construction' : (isEnergyDomain ? 'energy' : (isSecurityDomain ? 'security' : 'general')))),
    },
  };
}

function calcBaseScenario(params) {
  const p = params;
  const staff = p.staff || 0;
  const salary = p.salary || 80000;
  const workingDays = p.workingDays || 250;
  const shifts = p.shifts || 1;
  const area = p.area || 0;
  const electricityRate = p.electricity || 10;

  const avgSalaryAnnual = salary * 12;
  const totalLaborCost = staff * avgSalaryAnnual;
  const totalElectricity = area * (electricityRate || 0) * 12;
  const totalOpex = totalLaborCost + totalElectricity;

  return {
    robotCount: 0,
    totalCapex: 0,
    totalAnnualOpex: totalOpex,
    annualSavings: 0,
    netAnnualEffect: 0,
    payback: 0,
    npv: 0,
    roi: 0,
    tco: 0,
    co2Reduction: 0,
    horizon: p.horizon || defaults.depreciationYears,
    laborCostAnnual: totalLaborCost,
    annualLaborCost: totalLaborCost,
    operationalCost: totalOpex,
    throughputPerRobot: 0,
    assumptions: {
      depreciationMethod: 'none',
      depreciationYears: 0,
      discountRate: defaults.discountRate,
      availability: 1,
      utilization: 1,
      horizon: p.horizon || defaults.depreciationYears,
    },
  };
}

function calcRaasScenario(params, solution) {
  const p = params;
  const m = solution.metrics || {};
  const horizon = p.horizon || defaults.depreciationYears;
  const monthlyRate = (p.raasMonthlyRate || 0.02);
  const contractYears = p.raasContractYears || horizon;
  const purchaseOptionPrice = (p.raasPurchaseOption || 0);
  const months = contractYears * 12;

  const robotCount = p.robotCount || 1;
  // База арендной модели — полный CAPEX решения (оборудование + инфраструктура +
  // ПО + интеграция + обучение). Иначе аренда обходилась бы заметно дешевле
  // покупки и сравнение сценариев было бы нечестным.
  const equipmentValue = p.raasBaseCapex || (robotCount * (m.capexPerUnit || 0));

  let totalPayments = 0;
  let capexPayments = 0;
  let opexPayments = 0;
  const monthlyPayment = (equipmentValue / months) * (1 + monthlyRate);
  totalPayments = monthlyPayment * months;
  opexPayments = totalPayments;

  const annualOpex = totalPayments / contractYears;
  const annualSavings = params.annualSavings || 0;
  const netAnnual = annualSavings - annualOpex;

  let payback = Infinity;
  let cumulative = -purchaseOptionPrice;
  for (let y = 1; y <= horizon; y++) {
    cumulative += netAnnual;
    if (cumulative >= 0 && payback === Infinity) {
      payback = y - 1 + (purchaseOptionPrice - (y > 1 ? netAnnual * (y - 1) : 0)) / netAnnual;
      if (payback < 1) payback = 1;
    }
  }

  let npv = 0;
  const dr = defaults.discountRate;
  for (let y = 1; y <= horizon; y++) {
    npv += netAnnual / Math.pow(1 + dr, y);
  }

  const roi = totalPayments > 0 ? ((annualSavings * horizon - totalPayments) / totalPayments) * 100 : 0;

  const raasIrr = computeProjectIRR(
    [purchaseOptionPrice || 0, monthlyPayment],
    annualSavings - annualOpex,
    horizon
  );

  return {
    robotCount,
    totalCapex: 0,
    totalAnnualOpex: annualOpex,
    annualSavings,
    netAnnualEffect: netAnnual,
    payback: isFinite(payback) ? payback : -1,
    npv,
    roi,
    irr: raasIrr.irr,
    dpp: raasIrr.dpp,
    tco: totalPayments + annualOpex * (horizon - contractYears),
    co2Reduction: (p.co2ReductionFactor || 0) * robotCount,
    horizon,
    equipmentValue,
    monthlyPayment,
    contractYears,
    purchaseOptionPrice,
    assumptions: {
      model: 'rental',
      monthlyRate,
      contractYears,
      hasPurchaseOption: purchaseOptionPrice > 0,
    },
  };
}

function sensitivityAnalysis(params, solution, baseMetric) {
  const paramKeys = ['capexPerUnit', 'operations', 'salary'];
  const variations = [-20, -10, 0, 10, 20];
  const results = {};
  // Решение может прийти без блока метрик (например, из внешней выгрузки)
  const baseMetrics = (solution && solution.metrics) ? solution.metrics : {};

  paramKeys.forEach(key => {
    results[key] = variations.map(v => {
      const modifiedParams = { ...params };
      const modifiedSolution = { ...solution, metrics: { ...baseMetrics } };

      const factor = 1 + v / 100;
      if (key === 'capexPerUnit') {
        modifiedSolution.metrics.capexPerUnit = (baseMetrics.capexPerUnit || 0) * factor;
      } else if (key === 'operations') {
        modifiedParams.operations = (params.operations || 0) * factor;
      } else if (key === 'salary') {
        modifiedParams.salary = (params.salary || 0) * factor;
      }

      const purchase = calcScenario(modifiedParams, modifiedSolution);
      const raas = calcRaasScenario({
        ...modifiedParams,
        robotCount: purchase.robotCount,
        annualSavings: purchase.annualSavings,
        raasBaseCapex: purchase.totalCapex,
      }, modifiedSolution);
      const loan = calcLoanScenario(modifiedParams, modifiedSolution, purchase);

      return {
        variation: v,
        purchase: { roi: purchase.roi, payback: purchase.payback, netAnnual: purchase.netAnnualEffect, capex: purchase.totalCapex, opex: purchase.totalAnnualOpex },
        raas: { roi: raas.roi, payback: raas.payback, netAnnual: raas.netAnnualEffect, capex: raas.totalCapex, opex: raas.totalAnnualOpex },
        loan: { roi: loan.roi, payback: loan.payback, netAnnual: loan.netAnnualEffect, capex: loan.totalCapex, opex: loan.totalAnnualOpex },
      };
    });
  });

  return results;
}

function calcAll(params, solution) {
  const base = calcBaseParams(params, solution);
  const baseScenario = calcBaseScenario(params);
  // Domain-aware params: carry object type / industry so the labor/productivity
  // correction (social/medical payback 3-7 years, not 3) is applied consistently.
  const domainParams = {
    ...params,
    objectType: params.objectType || params.objectTypeName || params.object_type,
    industry: params.industry || params.industryId || params.industryName,
  };
  const purchaseScenario = calcScenario({ ...domainParams, model: 'purchase' }, solution);
  const raasScenario = calcRaasScenario({
    ...domainParams,
    robotCount: purchaseScenario.robotCount,
    annualSavings: purchaseScenario.annualSavings,
    raasBaseCapex: purchaseScenario.totalCapex,
  }, solution);
  const loanScenario = calcLoanScenario(domainParams, solution, purchaseScenario);

  const sensitivity = sensitivityAnalysis(domainParams, solution);

  return {
    base: base,
    baseScenario,
    purchaseScenario,
    raasScenario,
    loanScenario,
    sensitivity,
    allParams: params,
    domain: String(domainParams.objectType || domainParams.industry || ''),
    assumptions: {
      ...defaults,
      ...params,
      depreciationMethod: params.amortizationMethod || defaults.amortizationMethod,
      depreciationYears: params.depreciationYears || defaults.depreciationYears,
      discountRate: params.discountRate !== undefined ? params.discountRate : defaults.discountRate,
    },
  };
}

function calcBaseParams(params, solution) {
  const p = { ...defaults, ...params };
  const m = solution.metrics || {};
  const operations = p.operations || 0;
  const workingDays = p.workingDays || 250;
  const shifts = p.shifts || 1;
  const throughput = m.throughput || 0;

  const effectiveHoursPerDay = throughput > 0 ? Math.min(24, shifts * 8) : 0;
  const totalHoursPerYear = workingDays * effectiveHoursPerDay;
  let robotCount = 1;
  if (throughput > 0 && totalHoursPerYear > 0) {
    robotCount = Math.max(1, Math.ceil(operations / (throughput * totalHoursPerYear)));
  }
  const availability = p.robotAvailability !== undefined ? p.robotAvailability : defaults.robotAvailability;
  const utilization = p.robotUtilization !== undefined ? p.robotUtilization : defaults.robotUtilization;
  robotCount = Math.ceil(robotCount / (availability * utilization));

  return {
    robotCount,
    throughput: m.throughput || 0,
    throughputPerRobot: throughput,
    operatingHours: effectiveHoursPerDay,
    totalHoursPerYear,
    availability,
    utilization,
  };
}

function classifyPayback(payback) {
  if (payback < 0) return { label: 'Не окупается', color: 'danger' };
  if (payback <= 1) return { label: 'Менее 1 года', color: 'success' };
  if (payback <= 3) return { label: '1-3 года', color: 'success' };
  if (payback <= 5) return { label: '3-5 лет', color: 'warning' };
  if (payback <= 10) return { label: '5-10 лет', color: 'warning' };
  return { label: 'Более 10 лет', color: 'danger' };
}

module.exports = {
  calcScenario,
  calcBaseScenario,
  calcRaasScenario,
  calcLoanScenario,
  calcAll,
  sensitivityAnalysis,
  classifyPayback,
  defaults,
  calcBaseParams,
};
