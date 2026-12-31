//go:build ignore

// Run from the emitted Go module with mise run openapi.
package main

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"maps"
	"os"
	"reflect"
	"slices"
	"strings"

	"vigilo/agent"
	"vigilo/ascii"
	"vigilo/server"
	"vigilo/storage"
)

type object = map[string]any

var schemas = object{}

func wireValues[T interface{ AsStr() string }](variants []T) []string {
	values := make([]string, len(variants))
	for i, variant := range variants {
		values[i] = variant.AsStr()
	}
	return values
}

// give each wire projection a stable name independent of Go type arguments
func schemaName(t reflect.Type) string {
	switch t {
	case reflect.TypeFor[server.CheckInfo[storage.Sample]]():
		return "CheckInfo"
	case reflect.TypeFor[server.CheckInfo[server.SampleSummary]]():
		return "CheckOverview"
	case reflect.TypeFor[server.StatusSnapshot[storage.Sample]]():
		return "StatusSnapshot"
	case reflect.TypeFor[server.StatusSnapshot[server.SampleSummary]]():
		return "StatusSummary"
	}
	return t.Name()
}

// Follow JSON tags on the emitted types. Fail on unfamiliar wire types.
func schema(t reflect.Type) object {
	if t.PkgPath() == "github.com/ivov/lisette/prelude" && strings.HasPrefix(t.Name(), "Option[") {
		value, ok := t.FieldByName("SomeVal")
		if !ok {
			panic("unrecognized Lisette Option")
		}
		return object{"anyOf": []object{schema(value.Type), {"type": "null"}}}
	}
	switch t.Kind() {
	case reflect.String:
		return object{"type": "string"}
	case reflect.Bool:
		return object{"type": "boolean"}
	case reflect.Int:
		return object{"type": "integer"}
	case reflect.Uint64:
		return object{"type": "integer", "minimum": 0}
	case reflect.Int64:
		return object{"type": "integer", "format": "int64"}
	case reflect.Float64:
		return object{"type": "number", "format": "double"}
	case reflect.Slice:
		return object{"type": "array", "items": schema(t.Elem())}
	case reflect.Struct:
		if t == reflect.TypeFor[agent.Report]() {
			return object{"oneOf": []object{
				schema(reflect.TypeFor[agent.JobResult]()),
				namedSchema("ScriptResult", reflect.TypeFor[agent.LocalResult[agent.UnitEvidence]]()),
				namedSchema("SystemdResult", reflect.TypeFor[agent.LocalResult[agent.UnitEvidence]]()),
				namedSchema("FileResult", reflect.TypeFor[agent.LocalResult[agent.FilesystemEvidence]]()),
				namedSchema("MountResult", reflect.TypeFor[agent.LocalResult[agent.FilesystemEvidence]]()),
				namedSchema("ResourceResult", reflect.TypeFor[agent.LocalResult[agent.ResourceEvidence]]()),
			}}
		}
		return namedSchema(schemaName(t), t)
	default:
		panic("unsupported JSON type " + t.String())
	}
}

func namedSchema(name string, t reflect.Type) object {
	ref := object{"$ref": "#/components/schemas/" + name}
	if _, exists := schemas[name]; exists {
		return ref
	}
	props := object{}
	required := []string{}
	schemas[name] = object{"type": "object", "properties": props, "additionalProperties": false}
	for _, field := range reflect.VisibleFields(t) {
		// history promotes the JSON fields of its embedded observation.
		if field.Anonymous && field.Type == reflect.TypeFor[storage.Sample]() && field.Tag.Get("json") == "" {
			continue
		}
		key, option, _ := strings.Cut(field.Tag.Get("json"), ",")
		if key == "-" {
			continue
		}
		if !field.IsExported() || key == "" || (option != "" && option != "omitempty" && option != "omitzero") || props[key] != nil {
			panic("unsupported JSON field " + name + "." + field.Name)
		}
		if option == "" {
			required = append(required, key)
		}
		shape := schema(field.Type)
		if variants, nullable := shape["anyOf"].([]object); option != "" && nullable {
			// omitted options never encode as an explicit null
			shape = variants[0]
		}
		props[key] = shape
	}
	schemas[name].(object)["required"] = required
	return ref
}

func constrain(model, field string, rules object) {
	props := schemas[model].(object)["properties"].(object)
	target := props[field].(object)
	maps.Copy(target, rules)
}

func constrainValue(model, field string, rules object) {
	props := schemas[model].(object)["properties"].(object)
	target := props[field].(object)
	if variants, ok := target["anyOf"].([]object); ok {
		target = variants[0]
	}
	maps.Copy(target, rules)
}

func evidence(properties object, required ...string) object {
	shape := object{"type": "object", "properties": properties}
	if len(required) != 0 {
		shape["required"] = required
	}
	return shape
}

func closedEvidence(properties object, required ...string) object {
	shape := evidence(properties, required...)
	shape["additionalProperties"] = false
	return shape
}

func observation(outcome string, data object, reasons ...string) object {
	return object{"type": "object", "properties": object{
		"outcome":  object{"const": outcome},
		"reason":   object{"enum": reasons},
		"evidence": data,
	}}
}

func localSchema(name, collector string, variants ...object) {
	outcomes := []string{"healthy", "unhealthy", "unavailable"}
	constrain(name, "collector", object{"description": "Registered local collector.", "const": collector})
	constrain(name, "outcome", object{"description": "The observed health or collector availability.", "enum": outcomes})
	constrain(name, "reason", object{"description": "Collector-specific reason for the outcome."})
	constrain(name, "evidence", object{"description": "Check results, or `null` when the collector is unavailable."})
	if collector == "script" {
		properties := schemas[name].(object)["properties"].(object)
		properties["evidence"] = object{"type": "null", "description": "Individual outputs remain on the source."}
		reasons := map[string][]string{}
		for _, result := range agent.ScriptResultVariants() {
			outcome, reason := result.Status()
			if !slices.Contains(outcomes, outcome) {
				panic("unknown script outcome " + outcome)
			}
			reasons[outcome] = append(reasons[outcome], reason)
		}
		for _, outcome := range outcomes {
			if len(reasons[outcome]) == 0 {
				panic("missing script reasons for " + outcome)
			}
			variants = append(variants, observation(outcome, object{"type": "null"}, reasons[outcome]...))
		}
	} else {
		variants = append(variants, observation("unavailable", object{"type": "null"}, wireValues(agent.UnavailableVariants())...))
	}
	schemas[name].(object)["oneOf"] = variants
}

const identityPattern = "^[a-z0-9_-]+$"

func jobSchema() {
	constrain("JobResult", "outcome", object{"description": "Source-reported completion state.", "enum": []string{"success", "failure", "skipped"}})
	constrain("JobResult", "stage", object{"description": "Short stage identifier.", "pattern": identityPattern, "maxLength": agent.MaxStageBytes})
	constrain("JobResult", "exit_status", object{"description": "Numeric exit status when available."})
	constrainValue("JobResult", "exit_status", object{"minimum": 0, "maximum": 255})
	constrain("JobResult", "duration_ms", object{"description": "Elapsed job time in whole milliseconds when measured. Omit when unknown. Does not affect success or deadlines.", "minimum": 0, "maximum": agent.MaxJobDurationMs})
}

func alertSchema() {
	constrain("CheckDetail", "job_timing", object{
		"description": "Current deadlines and the success used to calculate job age. Only present for a named job age policy.",
		"examples": []any{object{
			"captured_at_ms": 1700000100000, "last_success_at_ms": 1700000000000,
			"success_due_at_ms": 1700093600000, "report_due_at_ms": 1700000180000,
		}},
	})
	constrain("JobTiming", "captured_at_ms", object{"description": "Later of the server clock and the last committed evaluation for this check, in Unix milliseconds."})
	constrain("JobTiming", "last_success_at_ms", object{"description": "Success timestamp used for the current age deadline in Unix milliseconds, or `null` when none qualifies. A failure at the same timestamp disqualifies a success. This timestamp does not establish incident recovery."})
	constrain("JobTiming", "success_due_at_ms", object{"description": "Success deadline in Unix milliseconds, based on registration when no success qualifies."})
	constrain("JobTiming", "report_due_at_ms", object{"description": "Reporting deadline in Unix milliseconds, or `null` when not configured."})
	constrain("CheckDetail", "alert_policy", object{"description": "The configured named alert rule. Omitted for checks without a named policy."})
	constrain("AlertSettings", "name", object{"description": "The configured policy identifier.", "pattern": identityPattern, "maxLength": server.MaxNameBytes})
	constrain("AlertSettings", "certificate_within_ms", object{"description": "Alert at or below this remaining verified TLS lifetime in milliseconds.", "minimum": 1000})
	constrain("AlertSettings", "success_within_ms", object{"description": "Job success deadline in milliseconds. Independent of reporting freshness.", "minimum": 1000})
	constrain("AlertSettings", "agent", object{"description": "Registered agent whose contact is sampled.", "pattern": identityPattern, "maxLength": agent.MaxNameBytes})
	constrain("AlertSettings", "silent_after_ms", object{"description": "Maximum time since agent contact or initial registration, in milliseconds.", "minimum": 1000})
	gauges := []string{"memory_current_bytes"}
	scopes := []string{"systemd"}
	for _, scope := range resourceCollectors {
		seen := false
		for _, name := range agent.ResourceFields(scope) {
			if owner, ok := agent.GaugeCollector(name); ok && owner == scope {
				gauges = append(gauges, name)
				seen = true
			}
		}
		if seen {
			scopes = append(scopes, scope)
		}
	}
	constrain("AlertSettings", "collector", object{"description": "Local collector that supplies the gauge.", "enum": scopes})
	constrain("AlertSettings", "measurement", object{"description": "Gauge field in the collector's evidence. Thresholds use this field's raw units. For `read_only`, use 0 for writable or 1 for read-only.", "enum": gauges})
	constrain("AlertSettings", "above", object{"description": "A higher value breaches the rule.", "minimum": -273150, "maximum": agent.MaxCounter})
	constrain("AlertSettings", "below", object{"description": "A lower value breaches the rule.", "minimum": -273150, "maximum": agent.MaxCounter})
	constrain("AlertSettings", "clear_at", object{"description": "Recovery starts when the measurement reaches or passes this value in the healthy direction.", "minimum": -273150, "maximum": agent.MaxCounter})
	constrain("AlertSettings", "sustain_ms", object{"description": "Continuous observed breach required before counting failures, in milliseconds.", "minimum": 0})
	var variants []object
	for _, fields := range [][]string{
		{"certificate_within_ms"}, {"success_within_ms"}, {"agent", "silent_after_ms"},
		{"collector", "measurement", "above", "clear_at", "sustain_ms"},
		{"collector", "measurement", "below", "clear_at", "sustain_ms"},
	} {
		variants = append(variants, object{"required": fields, "maxProperties": len(fields) + 1})
	}
	schemas["AlertSettings"].(object)["oneOf"] = variants
}

func filesystemSchemas() {
	const file = "file"
	timed := evidence(object{"stage": object{"const": file}}, "modified_at_ms")
	at := func(stages ...string) object {
		return closedEvidence(object{"stage": object{"enum": stages}})
	}
	localSchema("FileResult", file,
		observation("healthy", timed, "present"),
		observation("healthy", at(file), "absent"),
		observation("unhealthy", timed, "stale"),
		observation("unhealthy", at(file), "missing", "wrong_type", "unsafe_path", "unexpected_entry"))
	localSchema("MountResult", "mount",
		observation("healthy", at("mount"), "mounted"),
		observation("unhealthy", at("mount", "sentinel"), "missing", "wrong_type", "unsafe_path"),
		observation("unhealthy", at("mount"), "not_mounted", "wrong_fs_type", "wrong_source"),
		observation("unhealthy", at("access"), "not_writable"))
}

var resourceCollectors = []string{"host", "disk", "network", "filesystem", "temperature"}

func resourceSchema() {
	props := schemas["ResourceEvidence"].(object)["properties"].(object)
	for key, field := range props {
		switch key {
		case "epoch":
			maps.Copy(field.(object), object{"pattern": "^[0-9a-f]{32}$", "description": "Opaque boot and device identity. A change interrupts rate calculations."})
		case "read_only":
			field.(object)["description"] = "Whether the observed filesystem is mounted read-only."
		case "temperature_millicelsius":
			maps.Copy(field.(object), object{"minimum": -273150, "maximum": 1000000, "description": "Temperature in thousandths of a degree Celsius."})
		case "memory_pressure_milli_percent":
			maps.Copy(field.(object), object{"minimum": 0, "maximum": 100000, "description": "Ten-second average of Linux `some` memory pressure, in thousandths of a percent."})
		default:
			maps.Copy(field.(object), object{"minimum": 0, "maximum": agent.MaxCounter})
		}
	}
	constrain("ResourceResult", "collector", object{"enum": resourceCollectors, "description": "Resource collector configured for this check."})
	constrain("ResourceResult", "outcome", object{"enum": []string{"healthy", "unavailable"}})
	constrain("ResourceResult", "reason", object{"description": "Whether the collector returned a measurement or why it failed."})
	constrain("ResourceResult", "evidence", object{"description": "Readings for this resource, or `null` on collection failure."})
	variants := []object{observation("unavailable", object{"type": "null"}, wireValues(agent.UnavailableVariants())...)}
	for _, scope := range resourceCollectors {
		fields := object{}
		required := []string{}
		for _, name := range agent.ResourceFields(scope) {
			fields[name] = object{}
			switch name {
			case "memory_pressure_milli_percent", "total_inodes", "available_inodes", "quota_used_bytes", "quota_limit_bytes":
			default:
				required = append(required, name)
			}
		}
		if scope == "host" || scope == "network" || scope == "disk" {
			fields["epoch"] = object{}
			required = append(required, "epoch")
		}
		shape := closedEvidence(fields, required...)
		if scope == "filesystem" {
			shape["dependentRequired"] = object{
				"available_inodes":  []string{"total_inodes"},
				"total_inodes":      []string{"available_inodes"},
				"quota_limit_bytes": []string{"quota_used_bytes"},
			}
		}
		variant := observation("healthy", shape, "measured")
		variant["properties"].(object)["collector"] = object{"const": scope}
		variants = append(variants, variant)
	}
	schemas["ResourceResult"].(object)["oneOf"] = variants
}

func systemdSchema() {
	constrain("UnitEvidence", "epoch", object{"pattern": "^[0-9a-f]{32}$", "description": "Opaque boot identity for cumulative service CPU time."})
	schemas["UnitEvidence"].(object)["dependentRequired"] = object{"epoch": []string{"cpu_usage_ms"}}
	constrain("UnitEvidence", "cpu_usage_ms", object{"description": "Cumulative host CPU time for this service cgroup in whole milliseconds, when available.", "maximum": agent.MaxCounter})
	constrain("UnitEvidence", "memory_current_bytes", object{"description": "Current host memory charged to the service cgroup in bytes, when available.", "maximum": agent.MaxCounter})
	loaded := object{"const": "loaded"}
	oneshot := object{"const": "oneshot"}
	success := object{"const": "success"}
	steady := object{"enum": []string{"active", "inactive"}}
	notLoaded := []string{"bad-setting", "error", "masked", "merged", "stub"}
	// absent units have no type, result or start time. only services have type and start.
	schemas["UnitEvidence"].(object)["oneOf"] = []object{
		closedEvidence(object{"load_state": object{"type": "string", "not": loaded}, "active_state": object{"type": "string"}}),
		closedEvidence(object{"load_state": loaded, "active_state": object{"type": "string"}, "result": object{"enum": []string{"success", "resources", "start-limit-hit"}}}, "result"),
		evidence(object{"load_state": loaded}, "service_type", "result", "start_monotonic_us"),
	}
	unit := func(fields object, required ...string) object {
		fields["load_state"] = loaded
		return evidence(fields, required...)
	}
	finished := func(start object) object {
		return unit(object{"service_type": oneshot, "active_state": steady, "result": success, "start_monotonic_us": start}, "service_type")
	}
	localSchema("SystemdResult", "systemd",
		observation("healthy", unit(object{"active_state": object{"const": "active"}}), "active"),
		observation("healthy", unit(object{"active_state": object{"const": "inactive"}, "result": success}, "service_type"), "idle"),
		observation("healthy", finished(object{"type": "integer", "minimum": 1}), "completed"),
		observation("unhealthy", evidence(object{"load_state": object{"const": "not-found"}}), "missing"),
		observation("unhealthy", evidence(object{"load_state": object{"enum": notLoaded}}), "not_loaded"),
		observation("unhealthy", unit(object{"active_state": object{"const": "failed"}}), "failed"),
		observation("unhealthy", unit(object{"active_state": steady, "service_type": oneshot, "result": object{"type": "string", "not": success}}, "service_type"), "failed"),
		observation("unhealthy", unit(object{"active_state": object{"type": "string", "not": object{"const": "failed"}}, "service_type": object{"type": "string", "not": oneshot}}, "service_type"), "wrong_type"),
		observation("unhealthy", finished(object{"const": 0}), "never_started"),
		observation("unhealthy", unit(object{"active_state": object{"type": "string", "not": object{"enum": []string{"active", "failed"}}}}), "unexpected_state"))
}

type operation struct {
	id          string
	tag         string
	summary     string
	description string
	response    string
	body        any
	example     object
}

func content(description string, shape, example object) object {
	return object{"description": description, "content": object{"application/json": object{"schema": shape, "example": example}}}
}

func errorResponse(body object, status int, code, message string) object {
	example := object{"error": object{"code": code, "message": message}}
	shape := object{"allOf": []object{body, {"const": example}}}
	description := message
	if status == 400 || status == 403 {
		// The explanation varies by request. Keep both fields visible to
		// tools that replace nested properties when flattening allOf.
		failure := maps.Clone(schemas["Failure"].(object))
		fields := maps.Clone(failure["properties"].(object))
		fields["code"] = object{"type": "string", "const": code}
		fields["message"] = maps.Clone(fields["message"].(object))
		fields["message"].(object)["examples"] = []string{message}
		failure["properties"] = fields
		failure["examples"] = []any{example["error"]}
		shape = maps.Clone(schemas["ErrorBody"].(object))
		shape["properties"] = object{"error": failure}
		description = "Check the path and query parameters. The message explains which rule failed."
		if status == 403 {
			description = "Check the required reader scope, admin access, or loopback host."
		}
	}
	response := content(description, shape, example)
	switch status {
	case 401:
		response["headers"] = object{"WWW-Authenticate": object{
			"required": true, "description": "Vigilo sends separate Bearer and Basic challenges.", "schema": object{"type": "string"},
		}}
	case 405:
		response["headers"] = object{"Allow": object{
			"required": true, "description": "Monitoring endpoints accept GET.", "schema": object{"type": "string", "const": "GET"},
		}}
	}
	return response
}

func describeMeasurements(identity object) {
	for _, name := range []string{"ResourceInfo", "ResourceHistory"} {
		constrain(name, "id", identity)
		constrain(name, "id", object{"description": "Stable configured check ID."})
		constrain(name, "source", object{"description": "Reporting host ID.", "pattern": identityPattern, "maxLength": ascii.MaxProtocolIdBytes})
		constrain(name, "scope", object{"description": "Guest values measure the runner on the host. The service scope includes other systemd services and timers. Only loaded services can supply cgroup counters.", "enum": []string{"host", "disk", "network", "filesystem", "temperature", "guest", "service"}})
	}
	for _, name := range []string{"ResourceList", "ResourceHistory"} {
		constrain(name, "captured_at_ms", object{"description": "Common end time in Unix milliseconds."})
	}
	constrain("ResourceList", "resources", object{"description": "Resources in ascending check ID order."})
	constrain("ResourceInfo", "name", object{"description": "Current display name.", "minLength": 1})
	constrain("ResourceInfo", "guest", object{"description": "Configured guest name on this host, or `null`."})
	constrain("ResourceInfo", "services", object{"description": "Independent service check IDs linked to this guest.", "items": identity, "uniqueItems": true})
	constrain("ResourceInfo", "observed_at_ms", object{"description": "Time of the current observation in Unix milliseconds, even when no measurement is available. The value is `null` if the observation is missing or later than `captured_at_ms`."})
	constrain("ResourceInfo", "stale", object{"description": "True if no reading remains or its reporting deadline has passed. Moving the clock back doesn't make an overdue reading fresh again."})
	constrain("ResourceInfo", "warning", object{"description": "A problem observed in the last report, such as a failed unit, exhausted capacity, or a reading outside its configured limit. A limit comparison uses the current policy and does not indicate whether an incident is open. Omitted when there is no observation or warning.", "minLength": 1, "maxLength": 256})
	constrain("ResourceInfo", "measurements", object{"description": "Values supported by the last observation. Unavailable values are omitted.", "maxItems": 9})
	constrain("ResourceHistory", "start_at_ms", object{"description": "Exclusive start time in Unix milliseconds."})
	constrain("ResourceHistory", "step_ms", object{"description": "Time spanned by one bucket in milliseconds.", "enum": []int{60000, 300000, 3600000}})
	constrain("ResourceHistory", "observed_at_ms", object{"description": "Last observation per bucket in Unix milliseconds, oldest first. Each empty bucket has a `null` timestamp.", "minItems": 60, "maxItems": 288})
	constrain("ResourceHistory", "series", object{"description": "Each series shares the bucket timestamps. Absent measurements have no usable values in this window.", "maxItems": 9})
	for _, name := range []string{"Measurement", "ResourceSeries"} {
		constrain(name, "metric", object{"description": "Stable measurement name.", "enum": []string{"cpu_usage_ms", "cpu_cores", "memory_current_bytes", "cpu_busy_ticks", "cpu_total_ticks", "cpu_utilization", "memory_total_bytes", "memory_available_bytes", "memory_pressure", "load_1m", "load_5m", "load_15m", "read_bytes", "write_bytes", "read_bytes_per_second", "write_bytes_per_second", "received_bytes", "transmitted_bytes", "received_bytes_per_second", "transmitted_bytes_per_second", "total_bytes", "available_bytes", "total_inodes", "available_inodes", "quota_used_bytes", "quota_limit_bytes", "read_only", "temperature"}})
		constrain(name, "unit", object{"description": "Unit shared by every value. Boolean measurements use 1 for true and 0 for false.", "enum": []string{"milliseconds", "cores", "bytes", "ticks", "percent", "tasks", "bytes_per_second", "inodes", "boolean", "celsius"}})
	}
	constrain("Measurement", "value", object{"description": "Observed value or rate."})
	constrain("ResourceSeries", "values", object{"description": "One value per bucket. A gap, reset, or missing sensor yields `null`.", "minItems": 60, "maxItems": 288})
	constrain("ResourceSeries", "minimum", object{"description": "Minimum non-null bucket value."})
	constrain("ResourceSeries", "maximum", object{"description": "Maximum non-null bucket value."})
	constrain("ResourceSeries", "mean", object{"description": "Arithmetic mean of non-null bucket values."})
	constrain("ResourceSeries", "count", object{"description": "Number of non-null bucket values.", "minimum": 1, "maximum": 288})
}

func document() object {
	source := object{"id": "storage", "last_report_at_ms": nil, "checks": []object{{"id": "backup", "collector": nil, "latest": nil, "received_at_ms": nil, "processed_at_ms": 1700000000000, "last_success_at_ms": nil, "report_due_at_ms": 1700028800000, "success_due_at_ms": nil, "missing": false, "stale": false}}}
	availability := object{"captured_at_ms": 1700000100000, "windows": []object{
		{"days": 1, "up_ms": 0, "down_ms": 0, "unknown_ms": 86400000, "uptime_percent": nil},
		{"days": 7, "up_ms": 0, "down_ms": 0, "unknown_ms": 604800000, "uptime_percent": nil},
		{"days": 30, "up_ms": 0, "down_ms": 0, "unknown_ms": 2592000000, "uptime_percent": nil},
	}}
	actionCounts := storage.IncidentActionSummary{Sent: 1}
	actionSummary := object{"incident_id": 1, "counts": actionCounts}
	agentExample := object{"name": "web", "last_contact_ms": nil, "offline_after_ms": server.DefaultOfflineAfter.Milliseconds(), "online": false}
	check := object{"id": "api", "name": "api", "kind": "http", "group": nil, "link": nil, "stale": false, "latest": nil}
	sample := object{"id": 42, "source": agent.ServerSource, "checked_at_ms": 1700000090000, "duration_ms": 7, "outcome": "up", "result": nil, "reason": nil, "status_code": 200, "tls_expires_at_ms": nil, "detail": nil}
	serverInfo := object{"started_at_ms": 1700000000122, "uptime_ms": 90001, "startup_grace_ms": 0, "in_startup_grace": false}
	incident := object{"id": 1, "check_id": "api", "check_name": "api", "source": agent.ServerSource, "state": "firing", "opened_at_ms": 1700000060000, "recovered_at_ms": nil, "last_success_at_ms": 1700000000000, "last_evidence_at_ms": 1700000090000, "consecutive_failures": 3, "consecutive_successes": 0, "reason": "unexpected_response", "status_code": 503, "detail": "unexpected HTTP status 503", "suppressed_by": nil, "silenced_by": nil, "next_reminder_at_ms": nil}
	transition := object{"id": 2, "incident_id": 1, "check_id": "api", "source": agent.ServerSource, "from_state": "pending", "to_state": "firing", "occurred_at_ms": 1700000060000, "consecutive_failures": 3, "consecutive_successes": 0, "reason": "unexpected_response", "status_code": 503, "detail": "unexpected HTTP status 503", "suppressed_by": nil, "silenced_by": nil}
	checkIncident := object{"check_id": "api", "check_name": "api", "state": "firing", "incident_id": 1, "consecutive_failures": 3, "consecutive_successes": 0, "last_success_at_ms": 1700000000000, "last_transition_at_ms": 1700000060000, "last_evidence_at_ms": 1700000090000, "reason": "unexpected_response", "status_code": 503, "detail": "unexpected HTTP status 503", "suppressed_by": nil, "silenced_by": nil, "next_reminder_at_ms": nil}
	silence := object{"id": "deploy", "starts_at_ms": 1700000000000, "ends_at_ms": 1700003600000, "checks": []string{"api"}, "groups": []string{}, "reason": "Planned maintenance", "active": true, "expired": false}
	notification := object{"id": 1, "event_id": "incident:1:open:alerts", "incident_id": 1, "transition_id": 2, "check_id": "api", "check_name": "api", "destination": "alerts", "destination_kind": "ntfy", "event_kind": "open", "status": "sent", "suppression_reason": nil, "attempt_count": 1, "max_attempts": 5, "created_at_ms": 1700000060000, "next_attempt_at_ms": nil, "completed_at_ms": 1700000060045, "last_status_code": 200, "last_error": nil}
	attempt := object{"id": 1, "notification_id": 1, "attempt_number": 1, "attempted_at_ms": 1700000060010, "duration_ms": 35, "outcome": "sent", "status_code": 200, "error_code": nil, "detail": nil}
	automation := object{"id": 1, "event_id": "automation:1:wake", "incident_id": 1, "transition_id": 2, "check_id": "api", "check_name": "api", "automation": "wake", "kind": "http_get", "status": "succeeded", "suppression_reason": nil, "created_at_ms": 1700000060000, "attempted_at_ms": 1700000060005, "completed_at_ms": 1700000060020, "duration_ms": 15, "status_code": 200, "error_code": nil, "detail": nil}
	actionHealth := object{"pending_notifications": 1, "pending_automations": 0, "last_attempt_at_ms": 1700000090000, "last_attempt_outcome": "retryable_error"}
	resource := object{"id": "worker", "name": "Worker", "source": "host", "scope": "service", "guest": nil, "services": []string{}, "observed_at_ms": 1700000090000, "stale": false, "measurements": []object{{"metric": "memory_current_bytes", "unit": "bytes", "value": 4096}}}
	times, memory := make([]any, 60), make([]any, 60)
	times[59], memory[59] = resource["observed_at_ms"], 4096
	routes := server.ReadRoutes()
	var endpoints []server.Endpoint
	for _, route := range routes {
		if route.Access.Name() == "incidents" {
			endpoints = append(endpoints, server.Endpoint{Path: route.Path, Access: route.Access.Name(), Query: route.Query})
		}
	}
	operations := map[server.ReadTag]operation{
		server.ReadIndex: {"listEndpoints", "Server", "List available endpoints",
			"Start here with any reader token or admin credentials. The response lists the other GET endpoints you can use, including path templates and optional query parameters. This example uses a token with only the `incidents` scope.",
			"Endpoints available with the supplied credentials.", server.EndpointList{}, object{"endpoints": endpoints}},
		server.ReadServer: {"getServer", "Server", "Get server status and uptime",
			"See when Vigilo started, how long it has been running, and whether active probes are waiting for the startup grace period to end. Uptime resets on restart.",
			"Server start time, uptime, and startup grace period.", server.ServerInfo{}, serverInfo},
		server.ReadReadiness: {"getReadiness", "Server", "Get readiness diagnostics",
			"Use admin credentials to see whether Vigilo can write to storage, run probes on schedule, and evaluate reported checks on time. You can also inspect pending actions. A monitored outage or a delivery error alone doesn't make the server unready. For a pass or fail response without authentication, use `GET /readyz`.",
			"Server diagnostics, even when the server isn't ready.", server.Readiness{}, object{
				"ready": false, "captured_at_ms": 1700000100000, "storage": "writable", "sampled_at_ms": 1700000099000,
				"active_probes": 3, "overdue_probes": []string{"api"}, "last_evaluation_at_ms": 1700000099500, "evaluation_overdue": false,
				"overdue_reports": 0, "dry_run": false, "actions": actionHealth,
			}},
		server.ReadStatus: {"getStatus", "Server", "Get a status snapshot",
			"Compare server uptime, check results, and agent status at the same point in time. Use `view=summary` to omit `result`, `detail`, and `tls_expires_at_ms` from each check's latest result.",
			"Timestamped snapshot of server, check, and agent status.", server.StatusSnapshot[storage.Sample]{}, object{"captured_at_ms": 1700000090123, "server": serverInfo, "checks": []object{check}, "agents": []object{agentExample}}},
		server.ReadChecks: {"listChecks", "Checks", "List checks",
			"See the latest result for each check. Vigilo lists checks by ID in ascending ASCII order. If no checks are configured, the list is empty.\n\nFor a pending check, `latest` is `null`. Reported checks keep their current state even after older results expire.",
			"Configured checks and their latest results.", server.CheckList{}, object{"checks": []object{check}}},
		server.ReadCheck: {"getCheck", "Checks", "Get a check",
			"Review the check's settings and latest result. Vigilo keeps the target URL or address private.\n\nFor HTTP and TCP probes, `latest` is the newest retained sample and `availability` measures elapsed uptime over known monitored time in the past 24 hours, seven days, and 30 days. For agent contact checks, `availability` is `null`. For reported checks, `latest` can remain available after history expires or show a missed deadline despite newer deliveries. If the ID doesn't match a configured check, Vigilo returns `404`.",
			"Check settings, latest result, and availability.", server.CheckDetail{}, object{"availability": availability, "alert_policy": object{"name": "renew", "certificate_within_ms": 1209600000}, "id": "api", "name": "api", "kind": "http", "group": nil, "link": nil, "source": agent.ServerSource, "report_within_ms": nil, "success_within_ms": nil, "interval_ms": 30000, "timeout_ms": 5000, "expected_status": nil, "follow_redirects": false, "failure_threshold": 3, "recovery_threshold": 2, "reminder_interval_ms": nil, "depends_on": []string{}, "guest": nil, "stale": false, "latest": nil}},
		server.ReadHistory: {"getCheckHistory", "Checks", "Get check history",
			fmt.Sprintf("Browse up to %d results per page. Results appear in descending ID order, even when timestamps match.\n\nTo load older results, copy `next_cursor` into the `cursor` parameter for the same check. Stop when `next_cursor` is `null`. Refresh the first page to see new results. Older results may expire between requests. After a server upgrade, start again at the first page. A cursor from an older version may return `400`.\n\nIf no results remain, `samples` is empty and `next_cursor` is `null`. An unknown check ID returns `404`.", storage.HistoryLimit),
			"Check results, the retention cutoff, and a cursor for older results.", server.HistoryPage{}, object{"samples": []object{sample}, "next_cursor": nil, "retained_since_ms": 1699395200000}},
		server.ReadResources: {"listResources", "Resources", "List resources",
			"Find resources by host and check ID. See the latest readings, how fresh they are, and which service checks belong to each guest.",
			"Resources and their latest readings at the time of the request.", server.ResourceList{}, object{"captured_at_ms": 1700000100000, "resources": []object{resource}}},
		server.ReadResourceHistory: {"getResourceHistory", "Resources", "Get resource history",
			"Choose `1h` for 60 one-minute buckets, `24h` for 288 five-minute buckets, or `7d` for 168 hourly buckets. Each bucket uses its last observation. Vigilo calculates rates from consecutive observations within the reporting deadline and excludes gaps (`null`) from summary statistics.",
			"Readings by time bucket and summary statistics for each measurement.", server.ResourceHistory{}, object{"id": "worker", "source": "host", "scope": "service", "start_at_ms": 1699996500000, "captured_at_ms": 1700000100000, "step_ms": 60000, "observed_at_ms": times, "series": []object{{"metric": "memory_current_bytes", "unit": "bytes", "values": memory, "count": 1, "minimum": 4096, "maximum": 4096, "mean": 4096}}}},
		server.ReadIncidentExport: {"exportIncidents", "Incidents", "Export incident changes",
			"Read transitions in ascending ID order, including recoveries and pending changes without an incident ID. Once the destination accepts the whole page, save `next_after` and pass it as `after` on the next request. An empty page keeps the same checkpoint.",
			"Transitions following the supplied checkpoint.", server.IncidentExport{}, object{"transitions": []object{transition}, "next_after": 2}},
		server.ReadCheckIncident: {"getCheckIncident", "Incidents", "Get incident state for a check",
			"See the check's incident state, streaks of failures and successes, last success, and reasons for suppressing alerts. A late failure at the same time as a reported success can shorten the current success streak. Previously closed incidents keep the counts recorded at recovery.",
			"Current incident state for the check.", server.CheckIncidentInfo{}, checkIncident},
		server.ReadIncidents: {"listIncidents", "Incidents", "List incidents",
			fmt.Sprintf("Browse up to %d incidents per page in descending ID order. Filter by `state` or `check`.", storage.IncidentsLimit),
			"Incidents matching the request and a cursor to older incidents.", server.IncidentList{}, object{"incidents": []object{incident}, "next_cursor": nil}},
		server.ReadIncident: {"getIncident", "Incidents", "Get an incident",
			"Retrieve a single incident by numeric ID.",
			"Incident state and latest evidence.", server.IncidentInfo{}, incident},
		server.ReadIncidentTransitions: {"listIncidentTransitions", "Incidents", "List incident transitions",
			fmt.Sprintf("Browse up to %d recorded state transitions for an incident in descending ID order.", storage.IncidentsLimit),
			"State transitions for the incident and a cursor to older transitions.", server.TransitionPage{}, object{"transitions": []object{transition}, "next_cursor": nil}},
		server.ReadSilences: {"listSilences", "Silences", "List maintenance silences",
			"See which maintenance silences are active, scheduled, or expired. Vigilo lists them in ascending ID order.",
			"Configured maintenance silences.", server.SilenceList{}, object{"silences": []object{silence}}},
		server.ReadActionSummaries: {"listActionSummaries", "Actions", "List action summaries",
			"Get notification and automation counts for each incident in the order requested. IDs with no actions, including unknown IDs, have zero counts. Automations in progress count as pending. Omit `incidents` to see only the current dry-run setting.",
			"Notification and automation counts.", server.ActionSummaryList{}, object{"dry_run": false, "summaries": []object{actionSummary}}},
		server.ReadNotifications: {"listNotifications", "Actions", "List notifications",
			fmt.Sprintf("Browse up to %d incident notifications per page in descending ID order. Filter by `incident`, `check`, `destination`, or `status`.", storage.IncidentsLimit),
			"Notifications matching the request and a cursor to older notifications.", server.NotificationList{}, object{"dry_run": false, "notifications": []object{notification}, "next_cursor": nil}},
		server.ReadNotification: {"getNotification", "Actions", "Get a notification",
			"Look up a notification by numeric ID to see its delivery status.",
			"Notification details and delivery status.", server.NotificationInfo{}, notification},
		server.ReadNotificationAttempts: {"listNotificationAttempts", "Actions", "List notification attempts",
			fmt.Sprintf("Browse up to %d delivery attempts for one notification per page in descending ID order.", storage.IncidentsLimit),
			"The notification, its delivery attempts, and a cursor for older attempts.", server.NotificationAttemptList{}, object{"notification": notification, "attempts": []object{attempt}, "next_cursor": nil}},
		server.ReadAutomations: {"listAutomations", "Actions", "List automation executions",
			fmt.Sprintf("Automations run only when an incident opens. Browse up to %d executions per page in descending ID order. Filter by `incident`, `check`, `automation`, or `status`.", storage.IncidentsLimit),
			"Automation executions matching the request and a cursor to older executions.", server.AutomationList{}, object{"automations": []object{automation}, "next_cursor": nil}},
		server.ReadAutomation: {"getAutomation", "Actions", "Get an automation execution",
			"Look up an automation execution by numeric ID to see what happened when the incident opened.",
			"Automation details and outcome.", server.AutomationInfo{}, automation},
		server.ReadSources: {"listSources", "Sources", "List reporting sources",
			"See the expected checks and last delivery for each registered source. The list includes sources that haven't reported yet.",
			"Reporting status ordered by source ID.", server.SourceList{}, object{"sources": []object{source}}},
		server.ReadSource: {"getSource", "Sources", "Get a reporting source",
			"Review the latest results and deadlines for each expected check. Agent heartbeats update the agent's online status. They don't count as source reports or extend check deadlines.",
			"Last delivery, expected checks, and reporting deadlines.", server.SourceInfo{}, source},
		server.ReadAgents: {"listAgents", "Agents", "List agents",
			"See which agents are online and when each one last checked in. Vigilo lists all registered agents by name in ascending ASCII order, even those that haven't sent a heartbeat yet. If no agents are registered, the list is empty.",
			"Registered agents and their last contact times.", server.AgentList{}, object{"captured_at_ms": 1700000090123, "agents": []object{agentExample}}},
		server.ReadAgent: {"getAgent", "Agents", "Get an agent",
			fmt.Sprintf("See when an agent last checked in and whether Vigilo considers it online. An agent stays online through its configured offline threshold (%g seconds by default) after contact. Vigilo determines this before rounding the timestamp to milliseconds.\n\nIf the agent has never sent a heartbeat, `last_contact_ms` is `null` and `online` is `false`. An unknown agent name returns `404`.", server.DefaultOfflineAfter.Seconds()),
			"Last contact and online status.", server.AgentInfo{}, agentExample},
	}
	errorBody := schema(reflect.TypeFor[server.ErrorBody]())
	constrain("Failure", "message", object{"minLength": 1, "description": "A human-readable explanation. Use `code` for automation."})
	failures := object{}
	paths := object{}
	identity := object{"type": "string", "pattern": identityPattern}
	cursor := object{"name": "cursor", "in": "query", "description": "Omit on the first request. For older records, pass `next_cursor` from the previous page with the same filters. Stop at `null`.", "schema": object{"type": "string", "minLength": 1}}
	notificationStatuses := wireValues(storage.NotificationStatusVariants())
	automationStatuses := wireValues(storage.AutomationStatusVariants())
	transportErrors := []string{"dns", "connect", "tls", "timeout"}
	actionErrors := slices.Concat(transportErrors, []string{"http_status", "error"})
	sampleReasons := slices.Concat(transportErrors, []string{"unexpected_response", "error", "job_failed", "local_unhealthy", "local_unavailable", "missing_report", "stale_success"})
	for _, route := range routes {
		tag := route.Operation.Tag
		op, ok := operations[tag]
		if !ok || paths[route.Path] != nil {
			panic("duplicate or undocumented route " + route.Path)
		}
		delete(operations, tag)
		params := []object{}
		_, rest, detail := strings.Cut(route.Path, "{")
		if detail {
			key, _, ok := strings.Cut(rest, "}")
			if !ok || key == "" || strings.Contains(rest, "{") {
				panic("invalid path " + route.Path)
			}
			integerPath := tag == server.ReadIncident || tag == server.ReadIncidentTransitions ||
				tag == server.ReadNotification || tag == server.ReadNotificationAttempts || tag == server.ReadAutomation
			description := "Use the `id` from the list of checks."
			paramSchema := identity
			var paramExample any = check["id"]
			if tag == server.ReadNotification || tag == server.ReadNotificationAttempts {
				description = "Use the numeric `id` of the notification."
				paramSchema = object{"type": "integer", "format": "int64", "minimum": 1}
				paramExample = 1
			} else if tag == server.ReadAutomation {
				description = "Use the numeric `id` of the automation execution."
				paramSchema = object{"type": "integer", "format": "int64", "minimum": 1}
				paramExample = 1
			} else if integerPath {
				description = "Use the numeric `id` of the incident."
				paramSchema = object{"type": "integer", "format": "int64", "minimum": 1}
				paramExample = 1
			} else if tag == server.ReadResourceHistory {
				description = "Use the `id` from the list of resources."
				paramExample = resource["id"]
			} else if tag == server.ReadSource {
				description = "Use the `id` from the list of sources."
				paramExample = source["id"]
			} else if key == "name" {
				description = "Use the `name` from the list of agents."
				paramExample = agentExample["name"]
			}
			params = append(params, object{"in": "path", "name": key, "description": description, "required": true, "schema": paramSchema, "example": paramExample})
		}
		switch tag {
		case server.ReadStatus:
			params = append(params, object{"name": "view", "in": "query", "description": "Request a compact snapshot for polling. Omit for full observations.", "schema": object{"type": "string", "enum": []string{"summary"}}})
		case server.ReadResourceHistory:
			params = append(params, object{"name": "window", "in": "query", "description": "Choose how much resource history to include, ending at the time of the request.", "schema": object{"type": "string", "enum": []string{"1h", "24h", "7d"}, "default": "24h"}, "example": "1h"})
		case server.ReadIncidentExport:
			params = append(params,
				object{"name": "after", "in": "query", "description": "After saving the whole page, pass `next_after` to get transitions with higher IDs. An empty page keeps the same checkpoint.", "schema": object{"type": "integer", "format": "int64", "minimum": 0, "default": 0}},
				object{"name": "limit", "in": "query", "description": "Choose how many transitions to return per page.", "schema": object{"type": "integer", "minimum": 1, "maximum": storage.IncidentsLimit, "default": storage.IncidentsLimit}},
			)
		case server.ReadHistory:
			params = append(params,
				object{"name": "limit", "in": "query", "description": "Choose how many results to return per page.", "example": 1, "schema": object{"type": "integer", "minimum": 1, "maximum": storage.HistoryLimit, "default": storage.HistoryLimit}},
				cursor,
			)
		case server.ReadIncidents:
			params = append(params,
				object{"name": "state", "in": "query", "description": "Filter by incident state (`firing` or `recovered`).", "schema": object{"type": "string", "enum": []string{"firing", "recovered"}}},
				object{"name": "check", "in": "query", "description": "Filter by configured check ID.", "schema": identity},
				object{"name": "limit", "in": "query", "description": "Choose how many incidents to return per page.", "example": 10, "schema": object{"type": "integer", "minimum": 1, "maximum": storage.IncidentsLimit, "default": storage.IncidentsLimit}},
				cursor,
			)
		case server.ReadIncidentTransitions:
			params = append(params,
				object{"name": "limit", "in": "query", "description": "Choose how many transitions to return per page.", "example": 10, "schema": object{"type": "integer", "minimum": 1, "maximum": storage.IncidentsLimit, "default": storage.IncidentsLimit}},
				cursor,
			)
		case server.ReadActionSummaries:
			params = append(params, object{
				"name": "incidents", "in": "query", "style": "form", "explode": false,
				"description": fmt.Sprintf("Supply up to %d distinct positive incident IDs separated by commas.", server.MaxSummaryIds),
				"example":     []int{1},
				"schema": object{"type": "array", "minItems": 1, "maxItems": server.MaxSummaryIds, "uniqueItems": true,
					"items": object{"type": "integer", "format": "int64", "minimum": 1, "maximum": int64(1<<63 - 1)}},
			})
		case server.ReadNotifications:
			params = append(params,
				object{"name": "incident", "in": "query", "description": "Filter by numeric incident ID.", "schema": object{"type": "integer", "format": "int64", "minimum": 1}},
				object{"name": "check", "in": "query", "description": "Filter by configured check ID.", "schema": identity},
				object{"name": "destination", "in": "query", "description": "Filter by configured notification destination ID.", "schema": identity},
				object{"name": "status", "in": "query", "description": "Filter by notification status.", "schema": object{"type": "string", "enum": notificationStatuses}},
				object{"name": "limit", "in": "query", "description": "Choose how many notifications to return per page.", "example": 10, "schema": object{"type": "integer", "minimum": 1, "maximum": storage.IncidentsLimit, "default": storage.IncidentsLimit}},
				cursor,
			)
		case server.ReadNotificationAttempts:
			params = append(params,
				object{"name": "limit", "in": "query", "description": "Choose how many notification attempts to return per page.", "example": 10, "schema": object{"type": "integer", "minimum": 1, "maximum": storage.IncidentsLimit, "default": storage.IncidentsLimit}},
				cursor,
			)
		case server.ReadAutomations:
			params = append(params,
				object{"name": "incident", "in": "query", "description": "Filter by numeric incident ID.", "schema": object{"type": "integer", "format": "int64", "minimum": 1}},
				object{"name": "check", "in": "query", "description": "Filter by configured check ID.", "schema": identity},
				object{"name": "automation", "in": "query", "description": "Filter by configured automation ID.", "schema": identity},
				object{"name": "status", "in": "query", "description": "Filter by automation execution status.", "schema": object{"type": "string", "enum": automationStatuses}},
				object{"name": "limit", "in": "query", "description": "Choose how many automation executions to return per page.", "example": 10, "schema": object{"type": "integer", "minimum": 1, "maximum": storage.IncidentsLimit, "default": storage.IncidentsLimit}},
				cursor,
			)
		}
		var query []string
		for _, param := range params {
			if param["in"] == "query" {
				query = append(query, param["name"].(string))
			}
		}
		if !slices.Equal(query, route.Query) {
			panic("query parameters disagree with route " + route.Path)
		}
		bodyType := reflect.TypeOf(op.body)
		shape := schema(bodyType)
		if tag == server.ReadStatus {
			// both views match empty inventories and pending checks
			shape = object{"anyOf": []object{shape, schema(reflect.TypeFor[server.StatusSnapshot[server.SampleSummary]]())}}
		}
		for name, example := range op.example {
			constrain(schemaName(bodyType), name, object{"examples": []any{example}})
		}
		responses := object{"200": content(op.response, shape, op.example)}
		for _, reason := range server.ApiErrorExamples() {
			if reason.Tag == server.ApiErrorMissing && !detail || reason.Tag == server.ApiErrorUnavailable && (tag == server.ReadIndex || tag == server.ReadServer || tag == server.ReadReadiness || tag == server.ReadSilences) {
				continue
			}
			status, code, message := server.ErrorDetails(reason)
			if failures[code] == nil {
				failures[code] = errorResponse(errorBody, status, code, message)
			}
			responses[fmt.Sprint(status)] = object{"$ref": "#/components/responses/" + code}
		}
		get := object{"operationId": op.id, "tags": []string{op.tag}, "summary": op.summary, "description": op.description, "parameters": params, "responses": responses}
		switch route.Access.Tag {
		case server.ReadAccessAdmin:
			get["security"] = []object{{"admin": []string{}}}
		case server.ReadAccessScope:
			get["security"] = []object{{"reader": []string{route.Access.Name()}}, {"admin": []string{}}}
		}
		paths[route.Path] = object{"get": get}
	}
	if len(operations) != 0 {
		panic("documentation for unregistered reads")
	}
	for name, description := range map[string]string{
		"Measurement":             "A gauge, counter, or calculated rate.",
		"ResourceInfo":            "A configured resource and its latest measurements.",
		"ResourceList":            "Current resource measurements by reporting host and check ID.",
		"ResourceHistory":         "Resource history for the selected time window.",
		"ResourceSeries":          "Measurements and summary statistics for the selected time buckets.",
		"IncidentExport":          "One page of incident changes in ascending transition ID order.",
		"SourceList":              "Registered sources in ascending ID order.",
		"SourceInfo":              "A reporting source, its last delivery, and its expected checks.",
		"ExpectedCheck":           "An expected check with separate deadlines for missing reports and overdue successes.",
		"ScriptResult":            "Aggregate health of an isolated script. Individual outputs remain local.",
		"SystemdResult":           "An observation of a local systemd service or timer.",
		"FileResult":              "An observation of file presence, absence, or freshness.",
		"MountResult":             "An observation of a mount, its sentinel, or write access.",
		"ResourceResult":          "An observation of a configured host, disk, network interface, filesystem, or temperature sensor.",
		"ResourceEvidence":        "Cumulative CPU ticks and device bytes, instantaneous capacity and temperature, or load averages in thousandths. Optional measurements are omitted when unsupported. Available values cannot exceed totals.",
		"UnitEvidence":            "State of the systemd unit. Loaded services include service type and startup time.",
		"FilesystemEvidence":      "The stage of a filesystem check, with modification time for a regular file.",
		"JobResult":               "The job outcome reported by its source.",
		"AutomationInfo":          "The outcome of an automation triggered by an incident opening.",
		"AutomationList":          "One page of automation executions and a cursor to load older records.",
		"AgentInfo":               "A registered agent's last contact and current online state.",
		"AgentList":               "Registered agents in ascending ASCII order by name.",
		"GuestInfo":               "The configured guest, its host observation, and its independent HTTP or TCP checks.",
		"CheckDetail":             "A check's configuration, incident policy, current observation, and availability.",
		"Availability":            "Elapsed service availability measured at a single point in time.",
		"AvailabilityWindow":      "Elapsed time in a rolling window. Up, down, and unknown milliseconds sum to the full window.",
		"JobTiming":               "The server's current evaluation of a job age policy.",
		"AlertSettings":           "A named alert rule. Check observations remain independent of the resulting incident.",
		"CheckIncidentInfo":       "The current incident state for one check.",
		"CheckInfo":               "A summary of one check and its current observation.",
		"CheckOverview":           "A check with its current status for polling.",
		"SampleSummary":           "An observation without detailed evidence.",
		"ResourceSummary":         "Resource counts and the highest and lowest readings. Vigilo excludes missing, future, and overdue results from these measurements.",
		"StatusSummary":           "A timestamped snapshot with compact check observations.",
		"CheckList":               "Configured checks in ascending ASCII order by ID.",
		"NotificationAttemptInfo": "One attempt to send an incident notification.",
		"NotificationAttemptList": "A notification and one page of its attempts from the same database snapshot.",
		"EndpointList":            "Monitoring endpoints available to this caller.",
		"Endpoint":                "One GET endpoint and its access requirement.",
		"ErrorBody":               "Response body for a failed monitoring request.",
		"Failure":                 "Use the error code to handle the failure in your client. The message is safe to display.",
		"HistoryPage":             "One page of check results and a cursor you can use to request older results.",
		"HistorySample":           "A saved observation with its history row ID.",
		"ActionSummaryList":       "Current dry-run setting and action counts in request order.",
		"ActionSummaryInfo":       "Action counts for an incident.",
		"IncidentActionSummary":   "Notification and automation counts by status. Automation fields start with `automation_`.",
		"IncidentInfo":            "An incident record and its latest evidence.",
		"IncidentList":            "One page of incidents and a cursor to load older records.",
		"IncidentTransitionInfo":  "A recorded incident state transition.",
		"NotificationInfo":        "An incident notification and its delivery status.",
		"NotificationList":        "One page of notifications and a cursor to load older records.",
		"Sample":                  "A check result with timing, failure details, HTTP status, and verified TLS certificate expiration.",
		"ServerInfo":              "Server start time, uptime, and startup grace period.",
		"Readiness":               "Server readiness, including the latest storage check and overdue work.",
		"ActionHealth":            "Action backlog and latest recorded notification attempt across destinations.",
		"SilenceInfo":             "A maintenance window and its current status.",
		"SilenceList":             "Configured maintenance silences in ascending ID order.",
		"StatusSnapshot":          "Timestamped status snapshot of server uptime, configured checks, and registered agents.",
		"TransitionPage":          "One page of incident transitions and a cursor to load older transitions.",
	} {
		schemas[name].(object)["description"] = description
	}
	describeMeasurements(identity)
	constrain("EndpointList", "endpoints", object{"description": "Other GET endpoints available with these credentials."})
	constrain("Endpoint", "path", object{"description": "Path on this server. Replace each placeholder with a URL-encoded identifier.", "pattern": "^/api/v1/"})
	constrain("Endpoint", "access", object{"description": "Required reader scope, or `admin` for admin-only diagnostics.", "enum": []string{"monitoring", "incidents", "actions", "admin"}})
	constrain("Endpoint", "query", object{"description": "Optional query parameter names. Specify each at most once.", "uniqueItems": true})
	constrain("IncidentExport", "next_after", object{"description": "Pass this value as `after` to request the next page.", "minimum": 0})
	constrain("IncidentExport", "transitions", object{"description": "Incident state changes in ascending transition ID order.", "maxItems": storage.IncidentsLimit})
	for _, name := range []string{"CheckDetail", "CheckInfo", "CheckOverview"} {
		constrain(name, "id", identity)
		constrain(name, "id", object{"description": "Configured check ID."})
		constrain(name, "name", object{"description": "Display label for the check. Defaults to the full check ID.", "minLength": 1})
		constrain(name, "kind", object{"description": "Configured check kind.", "enum": []string{"http", "tcp", "reported", "agent"}})
		constrain(name, "group", object{"description": "Optional group label for organizing checks, or `null` when unset."})
		constrainValue(name, "group", object{"minLength": 1, "maxLength": server.MaxGroupBytes})
		constrain(name, "link", object{"description": "HTTP or HTTPS reference link, or `null` when unset. Percent-encoding can make the URL longer than the configured value."})
		constrainValue(name, "link", object{"minLength": 1})
		constrain(name, "stale", object{"description": "Whether a scheduled probe is overdue or a reporting deadline has expired."})
		constrain(name, "latest", object{"description": "The newest retained probe sample or the current reported check state, including any applicable deadline failure. Pending checks return `null`."})
	}
	constrain("CheckDetail", "availability", object{"description": "Elapsed availability for an HTTP or TCP probe. Reported and agent contact checks return `null`."})
	constrain("Availability", "captured_at_ms", object{"description": "Exclusive end of all three windows, in Unix milliseconds."})
	constrain("Availability", "windows", object{"description": "The past day, seven days, and 30 days, in that order.", "minItems": 3, "maxItems": 3})
	constrain("AvailabilityWindow", "days", object{"description": "Length in 24-hour days.", "enum": []int{1, 7, 30}})
	constrain("AvailabilityWindow", "up_ms", object{"description": "Milliseconds covered by passing observations.", "minimum": 0})
	constrain("AvailabilityWindow", "down_ms", object{"description": "Milliseconds covered by failing observations.", "minimum": 0})
	constrain("AvailabilityWindow", "unknown_ms", object{"description": "Milliseconds without a fresh result, including unmonitored periods.", "minimum": 0})
	constrain("AvailabilityWindow", "uptime_percent", object{"description": "`100 × up_ms / (up_ms + down_ms)`, or `null` without known time."})
	constrainValue("AvailabilityWindow", "uptime_percent", object{"minimum": 0, "maximum": 100})
	constrain("CheckDetail", "guest", object{"description": "Shared by a guest runner and its service probes. The value is `null` for unrelated checks. Compare the runner state with each probe's own result."})
	constrain("GuestInfo", "name", object{"description": "Guest name on this host.", "pattern": "^[a-zA-Z0-9_.:-]+$", "maxLength": 239})
	constrain("GuestInfo", "source", object{"description": "Reporting host ID.", "pattern": identityPattern, "maxLength": ascii.MaxProtocolIdBytes})
	constrain("GuestInfo", "runner", object{"description": "Reported systemd check ID.", "pattern": identityPattern, "maxLength": ascii.MaxProtocolIdBytes})
	constrain("GuestInfo", "services", object{"description": "Sorted service probe IDs. Empty for guests stopped by design.", "items": identity, "uniqueItems": true})
	constrain("GuestInfo", "expected", object{"description": "Configured runner expectation.", "enum": []string{"expected-running", "stopped-by-design"}})
	constrain("GuestInfo", "state", object{"description": "Runner state only. Pending means no report yet. Missing means the host missed its report deadline. Unavailable means no usable runner evidence.", "enum": []string{"pending", "missing", "unavailable", "running", "stopped", "failed", "transitioning"}})
	constrain("GuestInfo", "observed_at_ms", object{"description": "Last runner observation in Unix milliseconds, even when overdue. The value is `null` before the first report."})
	alertSchema()
	constrain("CheckDetail", "failure_threshold", object{"description": "Consecutive failed observations required before firing an incident.", "minimum": 1, "maximum": server.MaxThreshold})
	constrain("CheckDetail", "recovery_threshold", object{"description": "Consecutive successful observations required before recovering a firing incident.", "minimum": 1, "maximum": server.MaxThreshold})
	constrain("CheckDetail", "reminder_interval_ms", object{"description": "Configured repeat reminder interval in milliseconds, or `null` when disabled."})
	constrainValue("CheckDetail", "reminder_interval_ms", object{"minimum": 1000})
	constrain("CheckDetail", "depends_on", object{"description": "Sorted IDs of upstream checks whose firing incidents suppress notifications for this check.", "items": identity})
	for _, name := range []string{"Sample", "HistorySample", "SampleSummary", "IncidentInfo", "IncidentTransitionInfo", "CheckIncidentInfo"} {
		reasons := sampleReasons
		if name != "Sample" && name != "HistorySample" && name != "SampleSummary" {
			reasons = append(reasons, "certificate_expiring", "certificate_unverified", "measurement_threshold", "measurement_missing")
		}
		constrainValue(name, "reason", object{"enum": reasons})
		constrainValue(name, "status_code", object{"minimum": 100, "maximum": 999})
		if name != "SampleSummary" {
			constrainValue(name, "detail", object{"minLength": 1, "maxLength": storage.MaxDetailBytes})
		}
	}
	for _, name := range []string{"IncidentInfo", "IncidentTransitionInfo", "CheckIncidentInfo"} {
		constrain(name, "check_id", identity)
		constrain(name, "check_id", object{"description": "Configured check ID."})
		constrain(name, "consecutive_failures", object{"description": "Consecutive failed observations.", "minimum": 0})
		constrain(name, "consecutive_successes", object{"description": "Consecutive successful observations.", "minimum": 0})
		constrain(name, "reason", object{"description": "Failure category, or `null`."})
		constrain(name, "status_code", object{"description": "HTTP response status code, or `null`."})
		constrain(name, "detail", object{"description": "Failure details, or `null`."})
		constrain(name, "suppressed_by", object{"description": "Upstream check ID responsible for suppression, or `null`."})
		constrain(name, "silenced_by", object{"description": "Matching maintenance silence ID, or `null`."})
	}
	constrainValue("SilenceInfo", "reason", object{"minLength": 1, "maxLength": server.MaxReasonBytes})
	constrain("IncidentInfo", "id", object{"description": "Numeric incident identifier.", "minimum": 1})
	constrain("IncidentInfo", "check_name", object{"description": "Current display label for the check.", "minLength": 1})
	constrain("IncidentInfo", "source", object{"description": "Source identity that produced the observation.", "minLength": 1})
	constrain("IncidentInfo", "state", object{"description": "Incident state (`firing` or `recovered`).", "enum": []string{"firing", "recovered"}})
	constrain("IncidentInfo", "opened_at_ms", object{"description": "Unix timestamp in milliseconds when the incident transitioned to `firing`."})
	constrain("IncidentInfo", "recovered_at_ms", object{"description": "Unix timestamp in milliseconds when the incident recovered, or `null` while firing."})
	constrain("IncidentInfo", "last_success_at_ms", object{"description": "Most recent successful observation timestamp for this check in Unix milliseconds, or `null`."})
	constrain("IncidentInfo", "last_evidence_at_ms", object{"description": "Most recent observation timestamp attached to this incident in Unix milliseconds."})
	constrain("IncidentInfo", "next_reminder_at_ms", object{"description": "Next scheduled reminder timestamp in Unix milliseconds, or `null`."})
	schemas["ActionSummaryInfo"].(object)["examples"] = []any{actionSummary}
	constrain("ActionSummaryInfo", "counts", object{"examples": []any{actionCounts}})
	constrain("ActionSummaryList", "summaries", object{"maxItems": server.MaxSummaryIds})
	constrain("ActionSummaryInfo", "incident_id", object{"minimum": 1, "examples": []any{1}})
	for field := range schemas["IncidentActionSummary"].(object)["properties"].(object) {
		constrain("IncidentActionSummary", field, object{"minimum": 0})
	}
	constrain("IncidentList", "incidents", object{"description": "Matching incidents in descending ID order."})
	constrain("IncidentList", "next_cursor", object{"description": "Cursor for older incidents, or `null` at the end."})
	constrain("IncidentTransitionInfo", "id", object{"description": "Numeric transition identifier.", "minimum": 1})
	constrain("IncidentTransitionInfo", "incident_id", object{"description": "Associated incident ID, or `null` before firing."})
	constrainValue("IncidentTransitionInfo", "incident_id", object{"minimum": 1})
	constrain("IncidentTransitionInfo", "source", object{"description": "Source identity that triggered the transition.", "minLength": 1})
	constrain("IncidentTransitionInfo", "from_state", object{"description": "State before the transition.", "enum": []string{"unknown", "pending", "firing", "recovered"}})
	constrain("IncidentTransitionInfo", "to_state", object{"description": "State after the transition.", "enum": []string{"unknown", "pending", "firing", "recovered"}})
	constrain("IncidentTransitionInfo", "occurred_at_ms", object{"description": "Observation timestamp in Unix milliseconds when the transition occurred."})
	constrain("TransitionPage", "transitions", object{"description": "Recorded transitions in descending ID order."})
	constrain("TransitionPage", "next_cursor", object{"description": "Cursor for older transitions, or `null` at the end."})
	constrain("CheckIncidentInfo", "check_name", object{"description": "Display label for the check.", "minLength": 1})
	constrain("CheckIncidentInfo", "state", object{"description": "Current incident state (`unknown`, `pending`, `firing`, or `recovered`).", "enum": []string{"unknown", "pending", "firing", "recovered"}})
	constrain("CheckIncidentInfo", "incident_id", object{"description": "Latest or active incident ID, or `null`."})
	constrainValue("CheckIncidentInfo", "incident_id", object{"minimum": 1})
	constrain("CheckIncidentInfo", "last_success_at_ms", object{"description": "Most recent successful sample timestamp in Unix milliseconds, or `null`."})
	constrain("CheckIncidentInfo", "last_transition_at_ms", object{"description": "Timestamp of the most recent state transition in Unix milliseconds, or `null`."})
	constrain("CheckIncidentInfo", "last_evidence_at_ms", object{"description": "Timestamp of the most recent observation in Unix milliseconds, or `null`."})
	constrain("CheckIncidentInfo", "next_reminder_at_ms", object{"description": "Next scheduled reminder timestamp in Unix milliseconds, or `null`."})
	constrain("SilenceInfo", "id", identity)
	constrain("SilenceInfo", "id", object{"description": "Configured maintenance silence ID."})
	constrain("SilenceInfo", "starts_at_ms", object{"description": "Optional start timestamp in Unix milliseconds, or `null` when immediately active."})
	constrain("SilenceInfo", "ends_at_ms", object{"description": "Expiration timestamp in Unix milliseconds."})
	constrain("SilenceInfo", "checks", object{"description": "Sorted check IDs covered by this silence.", "items": identity})
	constrain("SilenceInfo", "groups", object{"description": "Sorted group names covered by this silence."})
	constrain("SilenceInfo", "reason", object{"description": "Operator reason for the maintenance window, or `null`."})
	constrain("SilenceInfo", "active", object{"description": "Whether the silence is currently in effect."})
	constrain("SilenceInfo", "expired", object{"description": "Whether the silence end time has passed."})
	constrain("SilenceList", "silences", object{"description": "All configured maintenance silences in ascending ID order."})
	constrain("AgentInfo", "last_contact_ms", object{"description": "Time of the last recorded heartbeat in Unix milliseconds, or `null` before the first heartbeat."})
	constrain("AgentInfo", "offline_after_ms", object{"description": "Time a heartbeat keeps this agent online, in whole milliseconds. An alert policy can set a separate silence threshold.", "minimum": 1000})
	constrain("AgentInfo", "online", object{"description": fmt.Sprintf("Vigilo marks the agent online if it last checked in within its configured offline threshold (default %g seconds), inclusive. It uses the full timestamp before rounding to milliseconds.", server.DefaultOfflineAfter.Seconds())})
	constrain("CheckList", "checks", object{"description": "All configured checks in ascending ID order, including pending checks."})
	constrain("AgentList", "captured_at_ms", object{"description": "Unix timestamp in milliseconds when Vigilo evaluated all agents' online status after reading their last contact times."})
	constrain("AgentList", "agents", object{"description": "All registered agents in ascending name order, including those never seen."})
	defaults := server.ReadinessSettings{}.WithDefaults()
	graceDefault := fmt.Sprintf(" The grace period defaults to three times `server.readiness.interval` (%g seconds with the default interval).", defaults.Grace.Seconds())
	constrain("Readiness", "ready", object{"description": "Whether `GET /readyz` would succeed at capture time."})
	constrain("Readiness", "captured_at_ms", object{"description": "Request snapshot time in Unix milliseconds."})
	constrain("Readiness", "storage", object{"description": "Storage is `unused` without a database, `failed` after a write or sampling error, `stale` when the last sample is older than `server.readiness.grace`, or `writable` otherwise." + graceDefault, "enum": []string{"unused", "failed", "stale", "writable"}})
	constrain("Readiness", "sampled_at_ms", object{"description": "Start of the most recent completed storage check, or `null` without a database."})
	constrain("Readiness", "active_probes", object{"description": "Number of scheduled HTTP and TCP probes.", "minimum": 0})
	constrain("Readiness", "overdue_probes", object{"description": "Sorted IDs of active probes missing a committed result beyond their scheduling allowance."})
	constrain("Readiness", "last_evaluation_at_ms", object{"description": "Last successful evaluation of reported check deadlines, or `null` without reported checks."})
	constrain("Readiness", "evaluation_overdue", object{"description": "Whether reported check evaluation has stalled for longer than `server.readiness.grace`." + graceDefault})
	constrain("Readiness", "overdue_reports", object{"description": "Report deadlines left unprocessed for longer than `server.readiness.grace` at sampling, or `null` without a sample." + graceDefault})
	constrainValue("Readiness", "overdue_reports", object{"minimum": 0})
	constrain("Readiness", "dry_run", object{"description": "Whether the server simulates actions."})
	constrain("Readiness", "actions", object{"description": "Action diagnostics at sampling, or `null` without a sample."})
	schemas["ActionHealth"].(object)["examples"] = []any{actionHealth}
	for field, example := range actionHealth {
		constrain("ActionHealth", field, object{"examples": []any{example}})
	}
	constrain("ActionHealth", "pending_notifications", object{"description": "Pending notifications, including retries and claimed work.", "minimum": 0})
	constrain("ActionHealth", "pending_automations", object{"description": "Pending and in-flight automation executions.", "minimum": 0})
	constrain("ActionHealth", "last_attempt_at_ms", object{"description": "Start time of the last recorded notification attempt, or `null` before the first attempt."})
	constrain("ActionHealth", "last_attempt_outcome", object{"description": "Result of that attempt, or `null` before the first attempt."})
	constrain("ServerInfo", "started_at_ms", object{"description": "Server process start time in Unix milliseconds."})
	constrain("ServerInfo", "startup_grace_ms", object{"description": "Configured startup grace period before active probes begin, in milliseconds.", "minimum": 0})
	constrain("ServerInfo", "in_startup_grace", object{"description": "Whether the server is currently inside its configured startup grace period."})
	constrain("ResourceSummary", "total", object{"minimum": 1, "description": "Configured resource and systemd checks."})
	constrain("ResourceSummary", "current", object{"minimum": 0, "description": "Checks with current measurements."})
	constrainValue("ResourceSummary", "highest_load_1m", object{"minimum": 0, "description": "Largest one-minute host load in tasks."})
	constrainValue("ResourceSummary", "least_free_percent", object{"minimum": 0, "maximum": 100, "description": "Smallest percentage of available filesystem bytes among nonempty filesystems."})
	constrainValue("ResourceSummary", "largest_cgroup_bytes", object{"minimum": 0, "description": "Largest measured guest or service memory usage in bytes."})
	for _, name := range []string{"StatusSnapshot", "StatusSummary"} {
		constrain(name, "resources", object{"description": "Omitted without resource or systemd checks. Unavailable measurements are `null`.", "examples": []any{object{"total": 3, "current": 2, "highest_load_1m": 0.83, "least_free_percent": 24.5, "largest_cgroup_bytes": nil}}})
		constrain(name, "captured_at_ms", object{"description": "Unix timestamp in milliseconds when Vigilo evaluated this snapshot."})
		constrain(name, "server", object{"description": "Server process uptime and startup grace status at `captured_at_ms`."})
		constrain(name, "checks", object{"description": "All configured checks in ascending ID order. Reported check deadlines also respect the last committed evaluation time."})
		constrain(name, "agents", object{"description": "All registered agents in ascending name order, evaluated at `captured_at_ms`."})
	}
	constrain("HistoryPage", "samples", object{"description": "Results in descending ID order, even when timestamps match or the clock moves backward.", "maxItems": storage.HistoryLimit})
	constrain("HistorySample", "id", object{"description": "Stable result ID within this database. Use it to recognize the same result across pages. Use `next_cursor` for pagination.", "minimum": 1})
	constrain("HistoryPage", "retained_since_ms", object{"description": "Earliest possible `checked_at_ms` on this page. Discard cached samples older than this cutoff."})
	constrain("SourceList", "sources", object{"description": "All registered sources in ascending ID order."})
	constrain("SourceInfo", "id", identity)
	constrain("SourceInfo", "id", object{"description": "Registered source ID."})
	constrain("SourceInfo", "last_report_at_ms", object{"description": "Latest receipt time across the checks currently assigned to this source, in Unix milliseconds. This is `null` if none has received a report."})
	constrain("SourceInfo", "checks", object{"description": "Expected checks in ascending ID order."})
	constrain("ExpectedCheck", "id", identity)
	constrain("ExpectedCheck", "id", object{"description": "Configured check ID."})
	constrain("ExpectedCheck", "latest", object{"description": "Latest accepted result by observation time. Older deliveries and observations superseded by a deadline remain in history."})
	constrain("ExpectedCheck", "received_at_ms", object{"description": "Latest time the server received a new run for this check, in Unix milliseconds, or `null` before the first delivery. An older observation can arrive later than the current result. Duplicate retries do not advance this time."})
	constrain("ExpectedCheck", "processed_at_ms", object{"description": "Earliest time the server can use to evaluate deadlines, in Unix milliseconds. Re-enabling a local check restarts this clock and preserves the history cutoff."})
	constrain("ExpectedCheck", "last_success_at_ms", object{"description": "Latest accepted success in Unix milliseconds, or `null` if none."})
	constrain("ExpectedCheck", "report_due_at_ms", object{"description": "Deadline for a new report in Unix milliseconds, or `null` if disabled."})
	constrain("ExpectedCheck", "success_due_at_ms", object{"description": "Deadline for a successful result in Unix milliseconds, or `null` if disabled."})
	constrain("ExpectedCheck", "missing", object{"description": "The reporting deadline has arrived without a new report."})
	constrain("ExpectedCheck", "stale", object{"description": "The success deadline has arrived without a fresh success."})
	constrain("ExpectedCheck", "collector", object{"description": "Registered collector, or `null` for a job."})
	constrainValue("ExpectedCheck", "collector", object{"enum": append([]string{"file", "mount", "systemd", "script"}, resourceCollectors...)})
	for _, name := range []string{"JobResult", "ScriptResult", "SystemdResult", "FileResult", "MountResult", "ResourceResult"} {
		constrain(name, "source", object{"description": "Source that reported this result.", "not": object{"const": agent.ServerSource}, "pattern": identityPattern, "maxLength": ascii.MaxProtocolIdBytes})
		constrain(name, "check", object{"description": "Configured check ID.", "pattern": identityPattern, "maxLength": ascii.MaxProtocolIdBytes})
		constrain(name, "run_id", object{"description": "Stable execution ID reused on retry.", "pattern": "^[a-zA-Z0-9._-]+$", "maxLength": agent.MaxRunIdBytes})
		constrain(name, "observed_at_ms", object{"description": "Original observation time in Unix milliseconds.", "minimum": 1})
	}
	localSchema("ScriptResult", "script")
	systemdSchema()
	filesystemSchemas()
	resourceSchema()
	constrain("FilesystemEvidence", "stage", object{"description": "Stage that produced the observation.", "enum": []string{"file", "mount", "sentinel", "access"}})
	constrain("FilesystemEvidence", "modified_at_ms", object{"description": "Modification time in Unix milliseconds for a present or stale file. A stale file was modified at or before the observation time.", "minimum": int64(-1 << 63), "maximum": int64(1<<63 - 1)})
	constrain("UnitEvidence", "load_state", object{"description": "LoadState from the local system manager.", "enum": []string{"loaded", "not-found", "bad-setting", "error", "masked", "merged", "stub"}})
	constrain("UnitEvidence", "active_state", object{"description": "ActiveState from the local system manager.", "enum": []string{"active", "inactive", "failed", "activating", "deactivating", "reloading", "refreshing", "maintenance"}})
	constrain("UnitEvidence", "service_type", object{"description": "Service type for a loaded service.", "enum": []string{"simple", "forking", "oneshot", "dbus", "notify", "notify-reload", "idle", "exec"}})
	constrain("UnitEvidence", "result", object{"description": "Systemd result for a loaded unit.", "enum": []string{"success", "resources", "start-limit-hit", "protocol", "timeout", "exit-code", "signal", "core-dump", "watchdog", "oom-kill", "exec-condition"}})
	constrain("UnitEvidence", "start_monotonic_us", object{"description": "Main process start time in microseconds on the host monotonic clock.", "maximum": ^uint64(0)})
	jobSchema()
	for _, name := range []string{"Sample", "HistorySample"} {
		constrain(name, "result", object{"description": "Original reported result, or `null` for probes and generated deadline failures."})
		constrain(name, "tls_expires_at_ms", object{"description": "Earliest verified TLS certificate expiration in Unix milliseconds, or `null` when unverified or not HTTPS."})
		constrain(name, "detail", object{"description": "Diagnostic message for local, failed, or skipped results, or `null` when absent."})
	}
	for _, name := range []string{"Sample", "HistorySample", "SampleSummary"} {
		constrain(name, "source", object{"description": "Identity of the source that recorded this observation.", "minLength": 1})
		constrain(name, "checked_at_ms", object{"description": "Unix time in milliseconds when a probe started or a source recorded a result. For missed deadlines, the current state of a local check uses the due time. History and job checks use the time the server detected the missed deadline."})
		constrain(name, "outcome", object{"description": "Whether the observation succeeded (`up`), failed (`down`), or was skipped.", "enum": []string{"up", "down", "skipped"}})
		constrain(name, "reason", object{"description": "Structured failure category when `outcome` is `down`, otherwise `null`."})
		constrain(name, "status_code", object{"description": "The HTTP status code the target returned, or `null` when unavailable."})
		constrain(name, "duration_ms", object{"description": "Probe duration in milliseconds, or zero for reported checks, agent contact, and deadline failures.", "minimum": 0})
	}
	constrain("AgentInfo", "name", identity)
	constrain("AgentInfo", "name", object{"description": "Registered agent name."})
	constrain("ServerInfo", "uptime_ms", object{"description": "How long the server has been running, in milliseconds. The dashboard shows whole seconds.", "minimum": 0})
	constrain("CheckDetail", "source", object{"description": "The assigned reporting source, or `server` for HTTP, TCP, and agent contact checks.", "pattern": identityPattern, "maxLength": ascii.MaxProtocolIdBytes})
	constrain("CheckDetail", "report_within_ms", object{"description": "Maximum interval between reports in milliseconds, or `null` when disabled."})
	constrain("CheckDetail", "success_within_ms", object{"description": "Maximum interval between successes in milliseconds, or `null` when disabled."})
	for _, field := range []string{"report_within_ms", "success_within_ms"} {
		constrainValue("CheckDetail", field, object{"minimum": 1000})
	}
	constrain("CheckDetail", "interval_ms", object{"description": "Configured probe interval or expected interval between reported results, in milliseconds.", "minimum": 1000})
	constrain("CheckDetail", "timeout_ms", object{"description": "Maximum probe duration in milliseconds, or zero for reported and agent contact checks.", "minimum": 0})
	constrain("CheckDetail", "expected_status", object{"description": "Sorted list of accepted HTTP status codes, or `null` for the default 2xx range and all non-HTTP checks."})
	constrainValue("CheckDetail", "expected_status", object{"minItems": 1, "uniqueItems": true, "items": object{"type": "integer", "minimum": 100, "maximum": 599}})
	constrain("CheckDetail", "follow_redirects", object{"description": "Whether HTTP redirects are followed, or `null` for non-HTTP checks."})
	constrain("HistoryPage", "next_cursor", object{"description": "Use this value as `cursor` to fetch older results for the same check. A value of `null` means you've reached the end."})
	constrain("NotificationInfo", "id", object{"description": "Numeric notification identifier.", "minimum": 1})
	constrain("NotificationInfo", "event_id", object{"description": "Stable event identifier sent in `X-Vigilo-Event-Id`.", "minLength": 1})
	constrain("NotificationInfo", "incident_id", object{"description": "Associated incident identifier.", "minimum": 1})
	constrain("NotificationInfo", "transition_id", object{"description": "Associated incident transition identifier, or `null` for reminders."})
	constrainValue("NotificationInfo", "transition_id", object{"minimum": 1})
	constrain("NotificationInfo", "check_id", identity)
	constrain("NotificationInfo", "check_id", object{"description": "Configured check ID."})
	constrain("NotificationInfo", "check_name", object{"description": "Current display label for the check.", "minLength": 1})
	constrain("NotificationInfo", "destination", identity)
	constrain("NotificationInfo", "destination", object{"description": "Configured notification destination ID."})
	constrain("NotificationInfo", "destination_kind", object{"description": "Notification transport kind (`ntfy` or `webhook`).", "enum": []string{"ntfy", "webhook"}})
	constrain("NotificationInfo", "event_kind", object{"description": "Incident lifecycle event (`open`, `recover`, or `reminder`).", "enum": wireValues(storage.EventKindVariants())})
	constrain("NotificationInfo", "status", object{"description": "Notification status.", "enum": notificationStatuses})
	constrain("NotificationInfo", "suppression_reason", object{"description": "Why the notification was suppressed, or `null`."})
	constrainValue("NotificationInfo", "suppression_reason", object{"enum": []string{"dependency", "silence", "cooldown", "superseded"}})
	constrain("NotificationInfo", "attempt_count", object{"description": "Recorded attempts, including interruptions reconciled at startup.", "minimum": 0})
	constrain("NotificationInfo", "max_attempts", object{"description": "Configured maximum attempts for this notification.", "minimum": 1})
	constrain("NotificationInfo", "created_at_ms", object{"description": "Unix timestamp in milliseconds when the notification was recorded."})
	constrain("NotificationInfo", "next_attempt_at_ms", object{"description": "Next scheduled retry timestamp in Unix milliseconds, or `null`."})
	constrain("NotificationInfo", "completed_at_ms", object{"description": "Completion timestamp in Unix milliseconds, or `null` while pending."})
	constrain("NotificationInfo", "last_status_code", object{"description": "HTTP status code from the most recent attempt, or `null`."})
	constrainValue("NotificationInfo", "last_status_code", object{"minimum": 100, "maximum": 999})
	constrain("NotificationInfo", "last_error", object{"description": "Failure summary from the latest attempt or from recovery after a server restart, or `null`."})
	constrainValue("NotificationInfo", "last_error", object{"minLength": 1, "maxLength": storage.MaxDetailBytes})
	constrain("NotificationList", "dry_run", object{"description": "Whether the server currently simulates notifications and automations, independent of the records on this page."})
	constrain("NotificationList", "notifications", object{"description": "Matching notifications in descending ID order."})
	constrain("NotificationList", "next_cursor", object{"description": "Cursor for older notifications, or `null` at the end."})

	constrain("NotificationAttemptInfo", "id", object{"description": "Numeric notification attempt identifier.", "minimum": 1})
	constrain("NotificationAttemptInfo", "notification_id", object{"description": "Parent notification identifier.", "minimum": 1})
	constrain("NotificationAttemptInfo", "attempt_number", object{"description": "1-based attempt number for this notification.", "minimum": 1})
	constrain("NotificationAttemptInfo", "attempted_at_ms", object{"description": "Attempt start timestamp in Unix milliseconds."})
	constrain("NotificationAttemptInfo", "duration_ms", object{"description": "Attempt duration in milliseconds, or zero when interrupted before the outcome was saved.", "minimum": 0})
	attemptOutcomes := wireValues(storage.AttemptResultKindVariants())
	constrain("NotificationAttemptInfo", "outcome", object{"description": "Outcome classification for this attempt.", "enum": attemptOutcomes})
	constrainValue("ActionHealth", "last_attempt_outcome", object{"enum": attemptOutcomes})
	constrain("NotificationAttemptInfo", "status_code", object{"description": "HTTP response status code, or `null`."})
	constrainValue("NotificationAttemptInfo", "status_code", object{"minimum": 100, "maximum": 999})
	constrain("NotificationAttemptInfo", "error_code", object{"description": "Error category, or `null` when sent."})
	constrainValue("NotificationAttemptInfo", "error_code", object{"enum": actionErrors})
	constrain("NotificationAttemptInfo", "detail", object{"description": "Failure details, or `null` when sent."})
	constrainValue("NotificationAttemptInfo", "detail", object{"minLength": 1, "maxLength": storage.MaxDetailBytes})
	constrain("NotificationAttemptList", "notification", object{"description": "The notification that owns the returned attempts. Its attempt_count covers all pages."})
	constrain("NotificationAttemptList", "attempts", object{"description": "Recorded attempts in descending ID order."})
	constrain("NotificationAttemptList", "next_cursor", object{"description": "Cursor for older attempts, or `null` at the end."})

	constrain("AutomationInfo", "id", object{"description": "Numeric automation execution identifier.", "minimum": 1})
	constrain("AutomationInfo", "event_id", object{"description": "Stable event identifier sent in `X-Vigilo-Event-Id`.", "minLength": 1})
	constrain("AutomationInfo", "incident_id", object{"description": "Associated incident identifier.", "minimum": 1})
	constrain("AutomationInfo", "transition_id", object{"description": "Associated incident transition identifier, or `null`."})
	constrainValue("AutomationInfo", "transition_id", object{"minimum": 1})
	constrain("AutomationInfo", "check_id", identity)
	constrain("AutomationInfo", "check_id", object{"description": "Configured check ID."})
	constrain("AutomationInfo", "check_name", object{"description": "Current display label for the check.", "minLength": 1})
	constrain("AutomationInfo", "automation", identity)
	constrain("AutomationInfo", "automation", object{"description": "Configured automation ID."})
	constrain("AutomationInfo", "kind", object{"description": "Automation kind (`http_get`).", "enum": []string{"http_get"}})
	constrain("AutomationInfo", "status", object{"description": "Automation execution outcome.", "enum": automationStatuses})
	constrain("AutomationInfo", "suppression_reason", object{"description": "Why the automation was suppressed, or `null`."})
	constrainValue("AutomationInfo", "suppression_reason", object{"enum": []string{"dependency", "silence"}})
	constrain("AutomationInfo", "created_at_ms", object{"description": "Unix timestamp in milliseconds when the automation was scheduled."})
	constrain("AutomationInfo", "attempted_at_ms", object{"description": "Execution start timestamp in Unix milliseconds, or `null`."})
	constrain("AutomationInfo", "completed_at_ms", object{"description": "Execution completion timestamp in Unix milliseconds, or `null`."})
	constrain("AutomationInfo", "duration_ms", object{"description": "Execution duration in milliseconds, or `null`."})
	constrainValue("AutomationInfo", "duration_ms", object{"minimum": 0})
	constrain("AutomationInfo", "status_code", object{"description": "HTTP response status code, or `null`."})
	constrainValue("AutomationInfo", "status_code", object{"minimum": 100, "maximum": 999})
	constrain("AutomationInfo", "error_code", object{"description": "Error category, or `null` on success."})
	constrainValue("AutomationInfo", "error_code", object{"enum": actionErrors})
	constrain("AutomationInfo", "detail", object{"description": "Outcome details, or `null`."})
	constrainValue("AutomationInfo", "detail", object{"minLength": 1, "maxLength": storage.MaxDetailBytes})
	constrain("AutomationList", "automations", object{"description": "Matching automation executions in descending ID order."})
	constrain("AutomationList", "next_cursor", object{"description": "Cursor for older automation executions, or `null` at the end."})
	return object{
		"openapi": "3.1.0",
		"info": object{
			"title":   "Vigilo Monitoring API",
			"version": "1.0.0-preview",
			"description": "Start with `GET /api/v1` to see which endpoints you can read. Poll `GET /api/v1/status?view=summary` for a compact snapshot of checks and agents. Follow an incident through recovery or export changes for another system.\n\n" +
				"The monitoring API is in preview. To send heartbeats or results, use the [agent protocol](/reference/agent-protocol/). To validate a local script, see the [integration protocol](/reference/integration-protocol/).\n\n" +
				"In password mode, send either a reader token or your admin credentials. If you've disabled authentication on a trusted loopback address, omit the `Authorization` header. Readiness diagnostics require admin credentials and are unavailable when authentication is disabled.\n\n" +
				"Timestamps count milliseconds since midnight UTC on January 1, 1970. Use only the query parameters listed for each endpoint and specify each one once.",
		},
		"servers": []object{{"url": "/", "description": "Use your Vigilo server's origin."}},
		"tags": []object{
			{"name": "Server", "description": "Review server uptime, diagnose readiness issues, and get a status snapshot."},
			{"name": "Checks", "description": "Review the latest results or browse a check's history."},
			{"name": "Resources", "description": "Compare current readings and explore resource history."},
			{"name": "Incidents", "description": "Review incidents, see each check's state, and export changes."},
			{"name": "Actions", "description": "Review notifications, delivery attempts, and automation outcomes."},
			{"name": "Silences", "description": "Review configured maintenance silences."},
			{"name": "Sources", "description": "Review each source's expected checks, latest results, and deadlines."},
			{"name": "Agents", "description": "Find out which agents are online and when they last reported."},
		},
		"security": []object{{"reader": []string{}}, {"admin": []string{}}},
		"paths":    paths,
		"components": object{
			"schemas":   schemas,
			"responses": failures,
			"securitySchemes": object{
				"reader": object{
					"type": "http", "scheme": "bearer",
					"description": "Use a reader token with the listed scope. Any reader can list available endpoints. Agent and source tokens can't read monitoring data.",
				},
				"admin": object{
					"type": "http", "scheme": "basic",
					"description": "Use your Vigilo admin username and password with HTTP Basic authentication. Admins can access every endpoint, including readiness diagnostics.",
				},
			},
		},
	}
}

func main() {
	check := flag.Bool("check", false, "check the committed contract")
	flag.Parse()
	const path = "../site/public/openapi.json"
	data, err := json.MarshalIndent(document(), "", "  ")
	if err != nil {
		panic(err)
	}
	data = append(data, '\n')
	if *check {
		current, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(current, data) {
			fmt.Fprintln(os.Stderr, "OpenAPI contract is stale. Run mise run openapi and review the diff.")
			os.Exit(1)
		}
	} else if err := os.WriteFile(path, data, 0644); err != nil {
		panic(err)
	}
}
