{{- define "db-stack.name" -}}
{{- default .Chart.Name .Values.nameOverride | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "db-stack.fullname" -}}
{{- if .Values.fullnameOverride -}}
{{- .Values.fullnameOverride | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- $name := default .Chart.Name .Values.nameOverride -}}
{{- if contains $name .Release.Name -}}
{{- .Release.Name | trunc 63 | trimSuffix "-" -}}
{{- else -}}
{{- printf "%s-%s" .Release.Name $name | trunc 63 | trimSuffix "-" -}}
{{- end -}}
{{- end -}}
{{- end -}}

{{- define "db-stack.chart" -}}
{{- printf "%s-%s" .Chart.Name .Chart.Version | replace "+" "_" | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "db-stack.selectorLabels" -}}
app.kubernetes.io/name: {{ include "db-stack.name" . }}
app.kubernetes.io/instance: {{ .Release.Name }}
{{- end -}}

{{- define "db-stack.labels" -}}
helm.sh/chart: {{ include "db-stack.chart" . }}
{{ include "db-stack.selectorLabels" . }}
app.kubernetes.io/version: {{ .Chart.AppVersion | quote }}
app.kubernetes.io/managed-by: {{ .Release.Service }}
{{- end -}}

{{- define "db-stack.serviceAccountName" -}}
{{- if .Values.serviceAccount.create -}}
{{- default (include "db-stack.fullname" .) .Values.serviceAccount.name -}}
{{- else -}}
{{- default "default" .Values.serviceAccount.name -}}
{{- end -}}
{{- end -}}

{{- define "db-stack.headlessName" -}}
{{- printf "%s-headless" (include "db-stack.fullname" .) | trunc 63 | trimSuffix "-" -}}
{{- end -}}

{{- define "db-stack.tlsSecretName" -}}
{{- if .Values.tls.existingSecret -}}
{{- .Values.tls.existingSecret -}}
{{- else -}}
{{- printf "%s-tls" (include "db-stack.fullname" .) -}}
{{- end -}}
{{- end -}}

{{- define "db-stack.peers" -}}
{{- $fullname := include "db-stack.fullname" . -}}
{{- $headless := include "db-stack.headlessName" . -}}
{{- $port := int .Values.raftNode.port -}}
{{- $peers := list -}}
{{- range $i := until (int .Values.replicaCount) -}}
{{- $peers = append $peers (printf "%s-%d.%s.%s.svc.cluster.local:%d" $fullname $i $headless $.Release.Namespace $port) -}}
{{- end -}}
{{- join "," $peers -}}
{{- end -}}

{{- define "db-stack.tlsChecksum" -}}
{{- if .Values.tls.existingSecret -}}
{{- printf "%s:%s" .Values.tls.existingSecret (toString (.Values.tls.secretRevision | default "")) | sha256sum -}}
{{- else -}}
{{- printf "%s:%v" (include "db-stack.tlsSecretName" .) .Values.tls.generation | sha256sum -}}
{{- end -}}
{{- end -}}
