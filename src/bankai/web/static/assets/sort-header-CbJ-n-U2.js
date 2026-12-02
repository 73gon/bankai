import{bF as i,cp as t,bc as w,bz as s}from"./index-jFPalLQe.js";/**
 * @license lucide-react v1.71.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const c={name:"arrow-down",size:24,node:[["path",{d:"M12 5v14",key:"s699le"}],["path",{d:"m19 12-7 7-7-7",key:"1idqje"}]]};c.node;const x=i(c);/**
 * @license lucide-react v1.71.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const d={name:"arrow-up-down",size:24,node:[["path",{d:"m21 16-4 4-4-4",key:"f6ql7i"}],["path",{d:"M17 20V4",key:"1ejh1v"}],["path",{d:"m3 8 4-4 4 4",key:"11wl7u"}],["path",{d:"M7 4v16",key:"1glfcx"}]]};d.node;const f=i(d);/**
 * @license lucide-react v1.71.0 - ISC
 *
 * This source code is licensed under the ISC license.
 * See the LICENSE file in the root directory of this source tree.
 */const p={name:"arrow-up",size:24,node:[["path",{d:"m5 12 7-7 7 7",key:"hav0vg"}],["path",{d:"M12 19V5",key:"x0mq9r"}]]};p.node;const y=i(p);function k({label:n,column:e,sort:o,onSort:h,align:r="left",className:u,...l}){const a=(o==null?void 0:o.key)===e,m=a?o.dir==="asc"?y:x:f;return t.jsx(w,{...l,numeric:r==="right",className:u,"aria-sort":a?o.dir==="asc"?"ascending":"descending":"none",children:t.jsxs("button",{type:"button",onClick:()=>h(e),className:s("group inline-flex w-full cursor-pointer items-center gap-1 rounded-item whitespace-nowrap uppercase transition-colors hover:text-foreground focus-ring",a&&"text-foreground",r==="right"&&"flex-row-reverse"),children:[n,t.jsx(m,{"aria-hidden":"true",className:s("size-3 shrink-0 transition-opacity",a?"opacity-100":"opacity-0 group-hover:opacity-50")})]})})}function v(n,e,o){return(n==null?void 0:n.key)===e?{key:e,dir:n.dir==="asc"?"desc":"asc"}:{key:e,dir:o[e]}}export{k as S,v as n};
