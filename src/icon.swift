import AppKit
let dst=URL(fileURLWithPath:CommandLine.arguments[1])
for size in [16,32,128,256,512] {
 for scale in [1,2] {
  let n=size*scale
  let bitmap=NSBitmapImageRep(bitmapDataPlanes:nil,pixelsWide:n,pixelsHigh:n,bitsPerSample:8,samplesPerPixel:4,hasAlpha:true,isPlanar:false,colorSpaceName:.deviceRGB,bytesPerRow:0,bitsPerPixel:0)!
  NSGraphicsContext.saveGraphicsState()
  NSGraphicsContext.current=NSGraphicsContext(bitmapImageRep:bitmap)
  let t=NSAffineTransform(); t.scale(by:CGFloat(n)/1024);t.concat()
  let bg=NSBezierPath(roundedRect:NSRect(x:88,y:88,width:848,height:848),xRadius:195,yRadius:195)
  NSGradient(starting:NSColor(calibratedWhite:0.21,alpha:1),ending:NSColor(calibratedWhite:0.065,alpha:1))!.draw(in:bg,angle:-80)
  for (a,b,color) in [(125,217,NSColor(calibratedRed:1,green:0.78,blue:0.47,alpha:1)),(-37,97,NSColor(calibratedRed:0.47,green:0.9,blue:0.8,alpha:1))]{
    let p=NSBezierPath();p.appendArc(withCenter:NSPoint(x:512,y:512),radius:278,startAngle:CGFloat(a),endAngle:CGFloat(b))
    p.lineWidth=72;p.lineCapStyle = .round;color.setStroke();p.stroke()
  }
  NSColor.white.setFill()
  for (i,h) in [97,194,305].enumerated(){
    NSBezierPath(roundedRect:NSRect(x:CGFloat(367+i*110),y:320,width:70,height:CGFloat(h)),xRadius:29,yRadius:29).fill()
  }
  NSGraphicsContext.restoreGraphicsState()
  let suffix=scale==1 ? "" : "@2x"
  try bitmap.representation(using:.png,properties:[:])!.write(to:dst.appendingPathComponent("icon_\(size)x\(size)\(suffix).png"))
 }
}
