'use strict';
const assert = require('node:assert/strict');
const {
    getAutomaticRfAssessment: assess, getRfMonitorWindow: windowModel, getRfMonitorHistory: archived,
} = require('../cors_dashboard/src/js/dashboard-rf.js');
const report = {source:'ubx_mon_rf',age_seconds:0,sample_count:4,warning_samples:2,critical_samples:0,episodes:1,
    coincident_cno_drops:1,quality_comparisons:3,current_severity:1};
const device = {timestamp:100,gnss_rf_monitor:report};
assert.match(assess(device,true,100).title,/kèm/);
assert.match(assess(device,false,100).title,/thiếu mẫu/);
assert.match(assess(device,true,146).title,/thiếu mẫu/);
assert.match(assess({...device,gnss_rf_monitor:{...report,current_severity:null}},true,100).title,/thiếu mẫu/);
assert.match(assess({...device,gnss_rf_monitor:{...report,sample_count:1}},true,100).title,/Đang thu mẫu/);
assert.equal(assess({},true,100).report,null);
assert.equal(assess({...device,gnss_rf_monitor:{...report,sample_count:Number.NaN}},true,100).report,null);
assert.equal(assess({...device,gnss_rf_monitor:{...report,source:'untrusted'}},true,100).report,null);
assert.match(assess({...device,gnss_rf_monitor:{...report,source:'unicore_rf',coincident_cno_drops:0}},true,100).title,/cảnh báo RF/);
console.log('PASS: automatic Pi RF report, warm-up, UM, unknown/stale/offline and malformed reports');

const history = {...report,observed_seconds:120,samples:[[120,0,null],[90,1,-4],[0,2,-1]]};
let model=windowModel({...device,gnss_rf_monitor:history},true,100);
assert.equal(model.elapsed,120);assert.equal(model.samples.length,3);assert.equal(model.age,0);
model=windowModel({...device,gnss_rf_monitor:{...history,observed_seconds:900}},true,100);
assert.equal(model.elapsed,600);
model=windowModel({...device,gnss_rf_monitor:{...report,first_sample_at:10,last_sample_at:130}},true,100);
assert.equal(model.elapsed,120);assert.equal(model.samples.length,0,'old agents must not fabricate sample points');
model=windowModel({...device,gnss_rf_monitor:{...history,samples:[[0,5,null],[0,1,Number.NaN],[-1,0,null],[0,0,null]]}},true,100);
assert.equal(model.samples.length,1);
model=windowModel({...device,gnss_rf_monitor:{...history,samples:[[590,1,null],[0,0,null]]}},true,120);
assert.equal(model.samples.length,1,'expired samples leave the timeline');
console.log('PASS: window progress, bounded rolling timeline, old agents and invalid/stale sample points');

model=windowModel({...device,gnss_rf_monitor:{...history,samples:[[0,1,0,6,4,-3,3]]}},true,100);
assert.equal(model.samples[0][2],0);assert.equal(model.samples[0][4],4);
const archiveReport={history_24h:{last_sample_at:7200,hours:[[3600,300,200,10,3,250,-5]]}};
assert.equal(archived(archiveReport).length,1);
assert.equal(archived({history_24h:{...archiveReport.history_24h,hours:[[3600,2,3,0,0,0,null]]}}).length,0);
assert.equal(archived({}).length,0);
console.log('PASS: median-zero spread, changed satellite count and bounded 24-hour archive');

const fixed={...report,source:'ubx_sec_sig',window_mode:'fixed',window_started_at:100,window_ends_at:700,observed_seconds:0,last_sample_at:100,first_sample_at:100};
model=windowModel({timestamp:100,gnss_receiver:{itfm_supported:false},gnss_rf_monitor:fixed},true,120);
assert.equal(model.fixed,true);assert.equal(model.elapsed,20);assert.equal(model.report.source,'ubx_sec_sig');
model=windowModel({timestamp:700,gnss_receiver:{itfm_supported:false},gnss_rf_monitor:{...fixed,window_started_at:700,window_ends_at:1300,last_sample_at:700,first_sample_at:700}},true,705);
assert.equal(model.elapsed,5,'new ten-minute period starts its progress again');
assert.equal(assess({timestamp:100,gnss_receiver:{itfm_supported:false},gnss_rf_monitor:report},true,100).report,null,'new firmware never falls back to MON-RF');
console.log('PASS: automatic SEC-SIG assessment and progress restart on the next ten-minute period');
