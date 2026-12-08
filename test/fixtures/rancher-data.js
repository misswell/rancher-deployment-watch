// 测试用 Rancher 资源样本：不连任何真实集群。

export const DEPLOYMENT = {
  metadata: {
    name: "payment-api",
    namespace: "payment",
    uid: "uid-deploy-1",
    resourceVersion: "1001",
    generation: 4,
    creationTimestamp: "2026-11-01T08:00:00Z",
    labels: { app: "payment-api", env: "prod" },
    annotations: { "deployment.kubernetes.io/revision": "4" }
  },
  spec: {
    replicas: 3,
    paused: false,
    selector: { matchLabels: { app: "payment-api" } },
    template: {
      metadata: { annotations: { "kubectl.kubernetes.io/restartedAt": "2026-11-20T10:00:00Z" } },
      spec: {
        containers: [
          { name: "payment-api", image: "registry.example.com/payment-api:1.4.2" },
          { name: "sidecar", image: "registry.example.com/fluent-bit:2.1" }
        ]
      }
    }
  },
  status: {
    replicas: 3,
    readyReplicas: 2,
    availableReplicas: 2,
    updatedReplicas: 3,
    unavailableReplicas: 1,
    observedGeneration: 4,
    conditions: [
      { type: "Available", status: "True", lastTransitionTime: "2026-11-20T10:05:00Z" },
      { type: "Progressing", status: "False", reason: "ProgressDeadlineExceeded", message: "ReplicaSet 超时" }
    ]
  }
};

export const REPLICA_SETS = [
  {
    metadata: {
      name: "payment-api-5d8f9c",
      namespace: "payment",
      uid: "uid-rs-2",
      creationTimestamp: "2026-11-20T10:00:00Z",
      annotations: { "deployment.kubernetes.io/revision": "4" },
      ownerReferences: [{ kind: "Deployment", name: "payment-api", uid: "uid-deploy-1", controller: true }]
    },
    spec: { replicas: 3, template: { spec: { containers: [{ name: "payment-api", image: "registry.example.com/payment-api:1.4.2" }] } } },
    status: { readyReplicas: 2, availableReplicas: 2 }
  },
  {
    metadata: {
      name: "payment-api-77c6bd",
      namespace: "payment",
      uid: "uid-rs-1",
      creationTimestamp: "2026-11-10T09:00:00Z",
      annotations: { "deployment.kubernetes.io/revision": "3" },
      ownerReferences: [{ kind: "Deployment", name: "payment-api", uid: "uid-deploy-1", controller: true }]
    },
    spec: { replicas: 0, template: { spec: { containers: [{ name: "payment-api", image: "registry.example.com/payment-api:1.4.1" }] } } },
    status: { readyReplicas: 0, availableReplicas: 0 }
  }
];

export const PODS = [
  {
    metadata: {
      name: "payment-api-5d8f9c-abc12",
      namespace: "payment",
      uid: "uid-pod-1",
      creationTimestamp: "2026-11-20T10:00:10Z",
      labels: { app: "payment-api" },
      ownerReferences: [{ kind: "ReplicaSet", name: "payment-api-5d8f9c", uid: "uid-rs-2", controller: true }]
    },
    spec: {
      nodeName: "node-a",
      serviceAccountName: "default",
      restartPolicy: "Always",
      containers: [
        { name: "payment-api", image: "registry.example.com/payment-api:1.4.2", readinessProbe: {}, livenessProbe: {} },
        { name: "sidecar", image: "registry.example.com/fluent-bit:2.1" }
      ],
      volumes: [{ name: "config" }]
    },
    status: {
      phase: "Running",
      podIP: "10.0.1.12",
      hostIP: "10.0.0.10",
      qosClass: "Burstable",
      conditions: [
        { type: "Ready", status: "True", lastTransitionTime: "2026-11-20T10:01:00Z" },
        { type: "ContainersReady", status: "True" }
      ],
      containerStatuses: [
        { name: "payment-api", image: "registry.example.com/payment-api:1.4.2", ready: true, restartCount: 2, state: { running: { startedAt: "2026-11-20T10:00:30Z" } }, lastState: { terminated: { reason: "OOMKilled", exitCode: 137, finishedAt: "2026-11-20T09:59:00Z" } } },
        { name: "sidecar", image: "registry.example.com/fluent-bit:2.1", ready: true, restartCount: 0, state: { running: {} } }
      ]
    }
  },
  {
    metadata: {
      name: "payment-api-5d8f9c-def34",
      namespace: "payment",
      uid: "uid-pod-2",
      creationTimestamp: "2026-11-20T10:00:12Z",
      labels: { app: "payment-api" },
      ownerReferences: [{ kind: "ReplicaSet", name: "payment-api-5d8f9c", uid: "uid-rs-2", controller: true }]
    },
    spec: { nodeName: "node-b", containers: [{ name: "payment-api", image: "registry.example.com/payment-api:1.4.2" }] },
    status: {
      phase: "Running",
      conditions: [{ type: "Ready", status: "False", reason: "ContainersNotReady", message: "readiness probe failing" }],
      containerStatuses: [
        { name: "payment-api", ready: false, restartCount: 7, state: { waiting: { reason: "CrashLoopBackOff", message: "back-off 5m0s restarting failed container" } } }
      ]
    }
  },
  {
    metadata: {
      name: "stray-pod",
      namespace: "payment",
      uid: "uid-pod-3",
      creationTimestamp: "2026-11-25T12:00:00Z"
    },
    spec: { nodeName: "node-a", containers: [{ name: "probe", image: "alpine:3" }] },
    status: { phase: "Pending", conditions: [{ type: "PodScheduled", status: "False", reason: "Unschedulable", message: "0/5 nodes available" }], containerStatuses: [] }
  }
];

export const EVENTS_CORE = [
  {
    metadata: { name: "evt-1", namespace: "payment", creationTimestamp: "2026-11-20T10:12:00Z" },
    type: "Warning",
    reason: "Unhealthy",
    message: "Readiness probe failed: connection refused",
    count: 12,
    firstTimestamp: "2026-11-20T10:02:00Z",
    lastTimestamp: "2026-11-20T10:12:00Z",
    source: { component: "kubelet", host: "node-b" },
    involvedObject: { kind: "Pod", name: "payment-api-5d8f9c-def34", namespace: "payment", uid: "uid-pod-2" }
  },
  {
    metadata: { name: "evt-2", namespace: "payment", creationTimestamp: "2026-11-20T10:03:00Z" },
    type: "Normal",
    reason: "Pulled",
    message: "Successfully pulled image",
    count: 1,
    firstTimestamp: "2026-11-20T10:03:00Z",
    lastTimestamp: "2026-11-20T10:03:00Z",
    involvedObject: { kind: "Pod", name: "payment-api-5d8f9c-abc12", namespace: "payment" }
  }
];

// events.k8s.io/v1 的字段形状：regarding / note / series。
export const EVENTS_V1 = [
  {
    metadata: { name: "evt-v1-1", namespace: "payment", creationTimestamp: "2026-11-20T10:15:00Z" },
    type: "Warning",
    reason: "BackOff",
    note: "Back-off restarting failed container",
    regarding: { kind: "Pod", name: "payment-api-5d8f9c-def34", namespace: "payment" },
    reportingController: "kubelet",
    reportingInstance: "node-b",
    eventTime: "2026-11-20T10:15:00Z",
    series: { count: 5, lastObservedTime: "2026-11-20T10:15:00Z" }
  }
];

export const NAMESPACES = [
  { metadata: { name: "payment", labels: { team: "pay" }, creationTimestamp: "2026-01-01T00:00:00Z" }, status: { phase: "Active" } },
  { metadata: { name: "kube-system", creationTimestamp: "2026-01-01T00:00:00Z" }, status: { phase: "Active" } }
];

export const NODES = [
  {
    metadata: { name: "node-a", uid: "uid-node-a", creationTimestamp: "2026-01-01T00:00:00Z", labels: { "node-role.kubernetes.io/control-plane": "" } },
    spec: { unschedulable: true, taints: [{ key: "NoSchedule", value: "", effect: "NoSchedule" }] },
    status: {
      conditions: [{ type: "Ready", status: "True" }],
      capacity: { cpu: "8", memory: "32Gi" },
      allocatable: { cpu: "7.8", memory: "31Gi" },
      addresses: [{ type: "InternalIP", address: "10.0.0.10" }],
      nodeInfo: { kubeletVersion: "v1.30.4" }
    }
  },
  {
    metadata: { name: "node-b", uid: "uid-node-b", creationTimestamp: "2026-01-01T00:00:00Z", labels: {} },
    status: { conditions: [{ type: "Ready", status: "False", reason: "KubeletNotReady", message: "PLEG" }], capacity: {}, addresses: [], nodeInfo: { kubeletVersion: "v1.30.4" } }
  }
];

export const SERVICES = [
  {
    metadata: { name: "payment-api", namespace: "payment" },
    spec: { type: "ClusterIP", clusterIP: "10.96.0.42", ports: [{ port: 8080, protocol: "TCP" }], selector: { app: "payment-api" }, externalIPs: [] }
  }
];

export const INGRESSES = [
  {
    metadata: { name: "payment-api", namespace: "payment" },
    spec: {
      ingressClassName: "nginx",
      rules: [{ host: "pay.example.com", http: { paths: [{ path: "/", pathType: "Prefix" }] } }],
      tls: [{ hosts: ["pay.example.com"] }]
    }
  }
];

export const ENDPOINTS = [
  {
    metadata: { name: "payment-api", namespace: "payment" },
    subsets: [{ addresses: [{ ip: "10.0.1.12" }], ports: [{ port: 8080 }] }]
  }
];

export const CURRENT_LOG = [
  "2026-11-20T10:11:00Z INFO starting payment-api 1.4.2",
  "2026-11-20T10:11:01Z INFO connected to db host=db.payment.svc",
  "2026-11-20T10:11:20Z ERROR upstream timeout order-service status=504",
  "2026-11-20T10:11:21Z INFO retry 1/3",
  "2026-11-20T10:11:40Z FATAL panic: runtime error: invalid memory address",
  "Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.signature",
  "password=S3cr3tPass"
].join("\n");

export const PREVIOUS_LOG = [
  "2026-11-19T22:00:00Z INFO boot",
  "2026-11-19T22:00:09Z ERROR failed to open config /etc/payment/config.yaml: no such file",
  "2026-11-19T22:00:10Z INFO exiting"
].join("\n");

export const CLUSTERS = [
  { id: "c-m-prod", name: "prod", state: "active", version: { gitVersion: "v1.30.4" }, status: { nodeCount: 2 }, provider: "rke2" },
  { id: "c-m-stage", name: "stage", state: "active", version: { gitVersion: "v1.29.6" }, status: { nodeCount: 1 } }
];

export const STATE_FULFILLING_PODS = [];
export const WATCHES = [
  {
    baseUrl: "https://rancher.example.com",
    clusterId: "c-m-prod",
    namespace: "payment",
    deployment: "payment-api",
    name: "",
    sourceUrl: "https://rancher.example.com/dashboard/c/c-m-prod/apps.deployment/payment/payment-api#pods"
  },
  {
    baseUrl: "https://rancher.example.com",
    clusterId: "c-m-prod",
    namespace: "kube-system",
    deployment: "coredns",
    name: "",
    sourceUrl: "https://rancher.example.com/dashboard/c/c-m-prod/apps.deployment/kube-system/coredns#pods"
  }
];
